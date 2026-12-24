// The test parent owns stdin and stdout. Only Tailcat's authenticated peer
// identity and a bounded request cross into the Orbit fixture.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

func TestRequestLimits(t *testing.T) {
	upload := `{"action":"reply","images":[{"data":"` + strings.Repeat("A", 40*1024) + `"}]}`
	queue := strings.Replace(upload, "reply", "queue", 1)
	for _, c := range []struct {
		name, frame     string
		paired, allowed bool
	}{
		{"small read", `{"action":"read"}`, false, true},
		{"paired upload", upload, true, true},
		{"bootstrap upload", upload, false, false},
		{"paired queued upload", queue, true, true},
		{"bootstrap queued upload", queue, false, false},
		{"large read", strings.Replace(upload, "reply", "read", 1), true, false},
		{"large steer", strings.Replace(upload, "reply", "steer", 1), true, false},
		{"oversized upload", upload + strings.Repeat(" ", pairedRequestLimit), true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			if got := readRequest(strings.NewReader(c.frame), c.paired); (got != nil) != c.allowed {
				t.Fatal("unexpected request admission")
			}
		})
	}
}

func TestGateway(t *testing.T) {
	s := &tailcat.Server{Region: region(t), Logf: logger.Discard}
	peer := os.Getenv("PILOT_PEER")
	if peer != "" {
		s.AllowClient = func(k key.NodePublic) bool { return k.String() == peer }
	}
	ln, err := s.Listen(t.Context(), "tcp", ":8642")
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	defer ln.Close()
	input := make(chan string)
	go func() {
		defer ln.Close()
		defer close(input)
		scanner := bufio.NewScanner(os.Stdin)
		scanner.Buffer(nil, 65536)
		for scanner.Scan() {
			input <- scanner.Text()
		}
	}()
	out := json.NewEncoder(os.Stdout)
	// This contains a secret. Never pass the address as a process argument.
	if err := out.Encode(map[string]string{"address": string(s.TailcatAddr())}); err != nil {
		t.Fatal(err)
	}
	for {
		c, err := ln.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		stop, err := exchangeFixture(s, c, input, out, peer != "")
		if err != nil {
			t.Fatal(err)
		}
		if stop {
			return
		}
	}
}

func exchangeFixture(s *tailcat.Server, c net.Conn, input <-chan string, out *json.Encoder, paired bool) (bool, error) {
	defer c.Close()
	peer, ok := s.PeerKey(c.RemoteAddr())
	if !ok {
		return false, nil
	}
	if err := c.SetDeadline(time.Now().Add(15 * time.Second)); err != nil {
		return false, err
	}
	data := readRequest(c, paired)
	if data == nil {
		return false, nil
	}
	if err := out.Encode(struct {
		Peer    string          `json:"peer"`
		Request json.RawMessage `json:"request"`
	}{peer.String(), data}); err != nil {
		return false, err
	}
	line, ok := <-input
	if !ok {
		return true, nil
	}
	if line == "drop" {
		return false, nil
	}
	// A client can disappear while the host is processing its request.
	_, _ = c.Write([]byte(line))
	return false, nil
}

func region(t *testing.T) *tailcfg.DERPRegion {
	relay := os.Getenv("PILOT_RELAY")
	if relay == "" {
		return integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1").Regions[1]
	}
	if ip, err := netip.ParseAddr(relay); err == nil {
		// Only for synthetic trials on a trusted private Wi-Fi network.
		if !ip.Is4() || !ip.IsPrivate() {
			t.Fatal("expected a private LAN IPv4 address")
		}
		return integration.RunDERPAndSTUN(t, logger.Discard, relay).Regions[1]
	}
	if len(relay) > 253 || !regexp.MustCompile(`^([a-zA-Z0-9-]+\.)+[a-zA-Z]{2,63}$`).MatchString(relay) {
		t.Fatal("invalid relay hostname")
	}
	return &tailcfg.DERPRegion{RegionID: 900, RegionCode: "pilot", Nodes: []*tailcfg.DERPNode{{
		Name: "900a", RegionID: 900, HostName: relay, DERPPort: 443, STUNPort: -1,
	}}}
}
