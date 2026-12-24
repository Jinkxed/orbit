// Orbit owns this helper through a private pipe. Only an authenticated
// WireGuard peer, never a key named in a request, identifies the caller.
package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/types/logger"
)

const (
	smallRequestLimit = 8 * 1024
	// Base64 expands the desktop's 10 MiB attachment budget. Leave space for JSON and text.
	pairedRequestLimit = 14 * 1024 * 1024
)

type identity struct {
	Key    key.NodePrivate
	PSK    tailcat.PresharedKey
	Region *tailcfg.DERPRegion
}

func main() {
	if run() != nil {
		os.Exit(1)
	} // Never print keys, packet contents or parse errors.
}

func run() error {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(nil, 128*1024)
	var config struct {
		Peer     string
		Identity *identity
	}
	if !scanner.Scan() || json.Unmarshal(scanner.Bytes(), &config) != nil {
		return errors.New("configuration")
	}
	input := make(chan string)
	go func() {
		for scanner.Scan() {
			input <- scanner.Text()
		}
		os.Exit(0) // Parent quit, even while listening or discovering a relay.
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	id := config.Identity
	if id == nil {
		info := tailcat.ConnInfo{RegionID: -1}
		if err := info.Expand(ctx, tailcat.ExpandForServer); err != nil {
			return err
		}
		id = &identity{key.NewNode(), tailcat.NewPresharedKey(), info.Region[0]}
	} else if config.Peer == "" || id.Key.IsZero() || id.PSK.IsZero() || id.Region == nil {
		return errors.New("invalid grant")
	}
	s := &tailcat.Server{Key: id.Key, PresharedKey: id.PSK, Region: id.Region, Logf: logger.Discard}
	if config.Peer != "" {
		s.AllowClient = func(k key.NodePublic) bool { return k.String() == config.Peer }
	}
	ln, err := s.Listen(ctx, "tcp", ":8642")
	if err != nil {
		return err
	}
	defer s.Close()
	defer ln.Close()
	out := json.NewEncoder(os.Stdout)
	if config.Peer == "" {
		id = nil
	} // The bootstrap can never be restored.
	if err = out.Encode(map[string]any{"address": s.TailcatAddr(), "identity": id}); err != nil {
		return err
	}
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		err = exchange(s, c, input, out, config.Peer != "")
		c.Close()
		if err != nil {
			return err
		}
	}
}

func exchange(s *tailcat.Server, c net.Conn, input <-chan string, out *json.Encoder, paired bool) error {
	peer, ok := s.PeerKey(c.RemoteAddr())
	if !ok {
		return nil
	}
	timeout := 15 * time.Second
	if paired {
		timeout = 90 * time.Second
	}
	if err := c.SetDeadline(time.Now().Add(timeout)); err != nil {
		return nil
	}
	data := readRequest(c, paired)
	if data == nil {
		return nil
	}
	if err := out.Encode(map[string]any{"peer": peer.String(), "request": json.RawMessage(data)}); err != nil {
		return err
	}
	_, _ = io.WriteString(c, <-input) // A lost receipt can be looked up by operation ID.
	return nil
}

// Larger frames are for uploads from an enrolled peer only.
func readRequest(r io.Reader, paired bool) json.RawMessage {
	limit := smallRequestLimit
	if paired {
		limit = pairedRequestLimit
	}
	data, err := io.ReadAll(io.LimitReader(r, int64(limit+1)))
	if err != nil || len(data) > limit || !json.Valid(data) {
		return nil
	}
	if len(data) > smallRequestLimit {
		var header struct{ Action string }
		if json.Unmarshal(data, &header) != nil {
			return nil
		}
		switch header.Action {
		case "reply", "start", "queue":
		default:
			return nil
		}
	}
	return data
}
