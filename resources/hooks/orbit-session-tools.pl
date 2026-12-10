#!/usr/bin/perl
# Orbit's session tools relay: the `orbit` MCP server a CLI starts for a run Orbit drives. It speaks MCP's stdio
# transport (one JSON-RPC message per line) and passes each message to Orbit over Orbit's Unix socket, one connection
# per message, so it keeps working across an Orbit restart. Messages are in flight at once (a slow start never holds
# up a call behind it), and each of Orbit's answers, one JSON-RPC message, is printed whole as it arrives.
#
#   orbit-session-tools.pl SOCKET RUN WAIT   (ORBIT_SHIFT_CAP in the environment for a shift worker's reporting server)
#
# WAIT is how many seconds one message may take in Orbit (launch.ts relayWaitS, just under the CLI's own limit for one
# call): starting a session waits for its CLI, and a wait on a side session for its turn.
# A message is one JSON-RPC message or a batch of them (an array). When Orbit cannot be reached, closes the connection
# without a whole answer, or takes longer than WAIT, a request gets a JSON-RPC error saying so, never silence its
# client would wait on; a notification gets nothing. It exits once its stdin has closed and every message in flight
# is answered.
use strict;
use warnings;
use IO::Select;
use IO::Socket::UNIX;
use JSON::PP;
use List::Util qw(max min);

my ($sock, $run, $WAIT) = @ARGV;
exit 2 unless defined $sock && defined $run && $run =~ /\A[A-Za-z0-9-]{1,128}\z/ && defined $WAIT && $WAIT =~ /\A[1-9][0-9]{0,4}\z/;
# A shift worker's relay carries its attempt's capability (ORBIT_SHIFT_CAP, from Orbit, never on the command line) in
# every envelope: Orbit then answers as that attempt's reporting server, and as nothing else.
my $cap = $ENV{ORBIT_SHIFT_CAP};
exit 2 if defined $cap && $cap !~ /\A[A-Za-z0-9_-]{32,128}\z/;
my $cap_field = defined $cap ? qq(,"cap":"$cap") : '';

$| = 1;
$SIG{PIPE} = 'IGNORE';

# What an answer that never came tells the agent about a start it may not see the end of.
my $MAY_HAVE_STARTED = 'if this was start_side_session or send_to_session, it may have gone through, so check list_side_sessions before trying again';

my $json = JSON::PP->new->canonical;

# Answers each request of a message Orbit did not answer with a JSON-RPC error, as one message or, for a batch, one
# array; a notification (no id) or a line that is not JSON gets nothing.
sub unanswered {
  my ($line, $why) = @_;
  my $msg = eval { $json->decode($line) };
  my @requests = grep { ref $_ eq 'HASH' && defined $_->{id} } (ref $msg eq 'ARRAY' ? @$msg : ($msg));
  my @errors = map { { jsonrpc => '2.0', id => $_->{id}, error => { code => -32000, message => "Orbit did not answer ($why)." } } } @requests;
  return unless @errors;
  print $json->encode(ref $msg eq 'ARRAY' ? \@errors : $errors[0]), "\n";
}

my $reading = IO::Select->new(\*STDIN);   # what is read: stdin, and each message's socket
my $writing = IO::Select->new;             # sockets whose message is not all sent yet
my %inflight;    # socket => { sock, line, out, got, deadline }
my $stdin = '';
my $stdin_open = 1;

# A message's socket is done with: it leaves both sets and is closed.
sub drop {
  my ($s) = @_;
  my $m = delete $inflight{$s};
  $reading->remove($s);
  $writing->remove($s);
  close $s;
  return $m;
}

sub finish {
  my ($s) = @_;
  my $m = drop($s);
  # Only a whole answer (one line, newline-terminated) is passed on; a cut one would break the client's stream.
  if ($m->{got} =~ /\A([\{\[][^\n]*\n)/) {
    print $1;
  } else {
    unanswered($m->{line}, "it closed the connection without an answer; $MAY_HAVE_STARTED");
  }
}

# Opens a message's connection and queues the message; it is written as the socket takes it, never blocking the
# loop, and its deadline runs from now.
sub send_line {
  my ($line) = @_;
  my $s = IO::Socket::UNIX->new(Type => SOCK_STREAM(), Peer => $sock);
  return unanswered($line, 'it is not reachable; is Orbit running?') unless $s;
  $s->blocking(0);
  $inflight{$s} = { sock => $s, line => $line, out => qq({"orbit":1,"run":"$run"$cap_field,"message":$line}\n), got => '', deadline => time + $WAIT };
  $reading->add($s);
  $writing->add($s);
}

while ($stdin_open || %inflight) {
  # Until the soonest deadline in flight, or for stdin alone when nothing is.
  my $wait = %inflight ? max(0, min(map { $_->{deadline} } values %inflight) - time) : undef;
  my ($readable, $writable) = IO::Select->select($reading, $writing->count ? $writing : undef, undef, $wait);
  for my $fh (@{ $writable // [] }) {
    my $m = $inflight{$fh} or next;
    my $n = syswrite($fh, $m->{out});
    if (defined $n) {
      substr($m->{out}, 0, $n, '');
      $writing->remove($fh) if $m->{out} eq '';
    } elsif (!$!{EAGAIN}) {
      drop($fh);
      unanswered($m->{line}, 'the message could not be sent; is Orbit running?');
    }
  }
  for my $fh (@{ $readable // [] }) {
    if ($fh == \*STDIN) {
      my $n = sysread(STDIN, my $chunk, 65536);
      if (!$n) {
        $stdin_open = 0;
        $reading->remove(\*STDIN);
        next;
      }
      $stdin .= $chunk;
      while ($stdin =~ s/\A([^\n]*)\n//) {
        my $line = $1;
        $line =~ s/\r\z//;
        send_line($line) if $line =~ /\A\s*[\{\[]/;
      }
      next;
    }
    my $m = $inflight{$fh} or next;
    my $n = sysread($fh, my $chunk, 65536);
    if (defined $n && $n > 0) {
      $m->{got} .= $chunk;
      next;
    }
    finish($fh) if defined $n || !$!{EAGAIN};
  }
  for my $m (grep { $_->{deadline} <= time } values %inflight) {
    drop($m->{sock});
    unanswered($m->{line}, "it took longer than $WAIT s; $MAY_HAVE_STARTED");
  }
}
exit 0;
