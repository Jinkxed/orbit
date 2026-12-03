#!/usr/bin/perl
# Orbit's hook forwarder: Claude Code and Codex run it for two hook events, and it reaches Orbit over Orbit's Unix
# socket. It never exits non-zero and prints nothing but a hook decision.
#
#   orbit-approval-forwarder.pl SOCKET PROVIDER approve WAIT
#     PermissionRequest: sends the request (the hook's stdin) and prints Orbit's answer, which is already the
#     provider's exact hook output. When Orbit is not running, the socket fails, the input is not JSON, or no answer
#     comes within WAIT seconds, it prints nothing, so the app's own approval prompt decides. It never runs longer
#     than WAIT seconds.
#
#   orbit-approval-forwarder.pl SOCKET PROVIDER notify SIGNALS
#     Notification (a session waiting on Chad): tells Orbit at once and does not wait for a reply. When Orbit cannot
#     be reached, it leaves the wait as a marker file SIGNALS/<session_id>.json instead, which Orbit reads when it
#     runs, so the state survives Orbit being closed. It never runs longer than a few seconds.
use strict;
use warnings;
use IO::Socket::UNIX;

my ($sock, $provider, $mode, $arg) = @ARGV;
exit 0 unless defined $sock && defined $provider && defined $mode && defined $arg;
exit 0 unless $provider =~ /\A(?:claude|codex)\z/;

# The hook's stdin as one line. Raw line breaks never sit inside a JSON string, so dropping them keeps it valid.
sub read_input {
  my $in = do { local $/; <STDIN> };
  die "no input\n" unless defined $in;
  $in =~ s/[\r\n]//g;
  die "not json\n" unless $in =~ /\A\s*\{/;
  return $in;
}

sub connect_orbit {
  return IO::Socket::UNIX->new(Type => SOCK_STREAM(), Peer => $sock);
}

if ($mode eq 'approve') {
  exit 0 unless $arg =~ /\A[1-9][0-9]{0,4}\z/;
  my $wait = $arg;
  my $out = eval {
    local $SIG{ALRM} = sub { die "timeout\n" };
    local $SIG{PIPE} = 'IGNORE';
    alarm $wait;
    my $in = read_input();
    my $s = connect_orbit() or die "no orbit\n";
    print {$s} qq({"orbit":1,"provider":"$provider","wait":$wait,"request":$in}\n) or die "send\n";
    my $reply = do { local $/ = "\n"; <$s> };
    alarm 0;
    close $s;
    $reply;
  };
  alarm 0;
  print $out if defined $out && $out =~ /\A\{"hookSpecificOutput":/;
  exit 0;
}

if ($mode eq 'notify') {
  my $signals = $arg;
  eval {
    local $SIG{ALRM} = sub { die "timeout\n" };
    local $SIG{PIPE} = 'IGNORE';
    alarm 5;
    my $in = read_input();
    my $sent = eval {
      my $s = connect_orbit() or die "no orbit\n";
      print {$s} qq({"orbit":1,"provider":"$provider","event":"notify","request":$in}\n) or die "send\n";
      close $s or die "close\n";
      1;
    };
    write_marker($signals, $in) unless $sent;
    alarm 0;
  };
  alarm 0;
  exit 0;
}

exit 0;

# The marker Orbit reads at launch: {"session_id","transcript_path","at"} at SIGNALS/<session_id>.json, written whole
# (a temp file renamed over it). Nothing is written for a session id that is not a plain id, or without a transcript.
sub write_marker {
  my ($dir, $in) = @_;
  require JSON::PP;
  my $req = eval { JSON::PP::decode_json($in) };
  return unless ref $req eq 'HASH';
  my ($sid, $tp) = ($req->{session_id}, $req->{transcript_path});
  return unless defined $sid && !ref $sid && $sid =~ /\A[A-Za-z0-9-]{1,128}\z/;
  return unless defined $tp && !ref $tp && $tp =~ m{\A/} && $tp !~ /[\x00-\x1f]/;
  return unless $dir =~ m{\A/};
  require File::Path;
  eval { File::Path::make_path($dir) } unless -d $dir;
  return unless -d $dir;
  my $at = int(time() * 1000);
  my $json = JSON::PP->new->canonical->encode({ session_id => $sid, transcript_path => $tp, at => $at + 0 });
  my $tmp = "$dir/.$sid.$$.tmp";
  open(my $fh, '>', $tmp) or return;
  print {$fh} "$json\n";
  close $fh;
  rename $tmp, "$dir/$sid.json" or unlink $tmp;
}
