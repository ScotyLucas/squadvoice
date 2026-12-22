package relay

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net"
	"path/filepath"
	"testing"
	"time"

	"squadvoice/server/internal/auth"
)

func freePort(t *testing.T) int {
	t.Helper()
	// A port free for both UDP and TCP. Ask the OS for a UDP port first: on
	// Windows, Hyper-V/Docker reserve UDP ranges that TCP ephemeral ports
	// may fall into.
	for i := 0; i < 50; i++ {
		u, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := u.LocalAddr().(*net.UDPAddr).Port
		u.Close()
		l, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", itoa(port)))
		if err == nil {
			l.Close()
			return port
		}
	}
	t.Fatal("no free port")
	return 0
}

func itoa(i int) string { return (&net.TCPAddr{Port: i}).String()[1:] }

func startRelay(t *testing.T) (*Server, Key) {
	t.Helper()
	dir := t.TempDir()
	cert, fp, _, err := auth.LoadOrCreateCert(filepath.Join(dir, "c.pem"), filepath.Join(dir, "k.pem"))
	if err != nil {
		t.Fatal(err)
	}
	secret, _ := NewSecret()
	s, err := NewServer(ServerConfig{
		BindAddress: "127.0.0.1", PublicPort: freePort(t), ControlPort: freePort(t),
		Cert: cert, Secret: secret, Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go s.Run(ctx)
	return s, Key{Secret: secret, Fingerprint: fp}
}

func startTunnel(t *testing.T, s *Server, k Key) *Tunnel {
	t.Helper()
	tun := NewTunnel(TunnelConfig{Address: s.ControlAddr().String(), Key: k, Logger: slog.New(slog.NewTextHandler(io.Discard, nil))})
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go tun.Run(ctx)
	return tun
}

func TestKeyRoundTrip(t *testing.T) {
	k := Key{Secret: bytes.Repeat([]byte{7}, 24), Fingerprint: "ab:" + string(bytes.Repeat([]byte("01:"), 30)) + "ff"}
	p, err := ParseKey(k.String())
	if err != nil || !bytes.Equal(p.Secret, k.Secret) || p.Fingerprint != k.Fingerprint {
		t.Fatalf("round trip: %+v %v", p, err)
	}
	for _, bad := range []string{"", "svr1:x", "svr2:" + k.String()[5:], "svr1:AAAA:00"} {
		if _, err := ParseKey(bad); err == nil {
			t.Errorf("ParseKey(%q) accepted", bad)
		}
	}
}

func TestTunnelTCPAndUDP(t *testing.T) {
	s, key := startRelay(t)
	tun := startTunnel(t, s, key)
	select {
	case <-tun.Ready():
	case <-time.After(10 * time.Second):
		t.Fatal("tunnel not ready")
	}
	if pub := tun.PublicUDPAddr(); pub.Port != s.PublicAddr().(*net.TCPAddr).Port {
		t.Fatalf("public udp %v", pub)
	}

	// TCP: a client connects to the relay, the home server echoes.
	ln := tun.Listener()
	go func() {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		io.Copy(c, c)
	}()
	c, err := net.Dial("tcp", s.PublicAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte("hello through the relay"))
	buf := make([]byte, 64)
	c.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, err := io.ReadAtLeast(c, buf, 23)
	if err != nil || string(buf[:n]) != "hello through the relay" {
		t.Fatalf("echo: %q %v", buf[:n], err)
	}

	// UDP both ways, with the client's real address visible at home.
	pc := tun.PacketConn()
	cu, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer cu.Close()
	relayUDP := &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: s.PublicAddr().(*net.TCPAddr).Port}
	cu.WriteTo([]byte("stun?"), relayUDP)
	pc.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, from, err := pc.ReadFrom(buf)
	if err != nil || string(buf[:n]) != "stun?" {
		t.Fatalf("home read: %q %v", buf[:n], err)
	}
	if from.String() != cu.LocalAddr().String() {
		t.Fatalf("home sees %v, want client %v", from, cu.LocalAddr())
	}
	pc.WriteTo([]byte("stun!"), from)
	cu.SetReadDeadline(time.Now().Add(5 * time.Second))
	n, src, err := cu.ReadFrom(buf)
	if err != nil || string(buf[:n]) != "stun!" {
		t.Fatalf("client read: %q %v", buf[:n], err)
	}
	if src.(*net.UDPAddr).Port != relayUDP.Port {
		t.Fatalf("reply came from %v, want the relay", src)
	}

	// Read deadline works (needed by the ICE UDP mux).
	pc.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, _, err := pc.ReadFrom(buf); err == nil {
		t.Fatal("expected timeout")
	} else if ne, ok := err.(net.Error); !ok || !ne.Timeout() {
		t.Fatalf("expected timeout error, got %v", err)
	}
}

func TestWrongKeyRejected(t *testing.T) {
	s, key := startRelay(t)
	bad := key
	bad.Secret = bytes.Repeat([]byte{1}, 24)
	tun := startTunnel(t, s, bad)
	select {
	case <-tun.Ready():
		t.Fatal("tunnel with a wrong secret became ready")
	case <-time.After(1500 * time.Millisecond):
	}
	if s.HomeConnected() {
		t.Fatal("relay accepted a wrong secret")
	}

	// A wrong fingerprint (someone else's relay) is refused by the home side.
	wrongFP := key
	wrongFP.Fingerprint = "00" + key.Fingerprint[2:]
	tun2 := startTunnel(t, s, wrongFP)
	select {
	case <-tun2.Ready():
		t.Fatal("tunnel accepted a relay with the wrong certificate")
	case <-time.After(1500 * time.Millisecond):
	}

	// Without a home server, client connections are closed right away.
	c, err := net.Dial("tcp", s.PublicAddr().String())
	if err == nil {
		c.SetReadDeadline(time.Now().Add(2 * time.Second))
		if _, err := c.Read(make([]byte, 1)); err == nil {
			t.Fatal("expected the relay to close the connection")
		}
		c.Close()
	}
}
