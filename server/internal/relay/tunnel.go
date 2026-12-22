package relay

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/yamux"
)

func netipParseAddrPort(s string) (netip.AddrPort, error) { return netip.ParseAddrPort(s) }

// TunnelConfig configures the home side.
type TunnelConfig struct {
	Address string // relay control address, "host:port"
	Key     Key
	Logger  *slog.Logger
}

// Tunnel keeps the home server connected to its relay (reconnecting as
// needed) and exposes the relayed traffic as a net.Listener (client TCP
// connections) and a net.PacketConn (client UDP datagrams).
type Tunnel struct {
	cfg TunnelConfig
	log *slog.Logger

	incoming chan net.Conn
	packets  chan packet
	closed   chan struct{}
	once     sync.Once
	ready    chan struct{}
	readyOne sync.Once

	mu       sync.Mutex
	dgram    net.Conn // current datagram stream (nil while disconnected)
	publicUD *net.UDPAddr
	sess     *yamux.Session
}

type packet struct {
	addr    *net.UDPAddr
	payload []byte
}

// NewTunnel creates a tunnel; call Run to connect.
func NewTunnel(cfg TunnelConfig) *Tunnel {
	return &Tunnel{
		cfg:      cfg,
		log:      cfg.Logger,
		incoming: make(chan net.Conn, 64),
		packets:  make(chan packet, 1024),
		closed:   make(chan struct{}),
		ready:    make(chan struct{}),
	}
}

// Ready is closed after the first successful connection.
func (t *Tunnel) Ready() <-chan struct{} { return t.ready }

// PublicUDPAddr is the relay's public media address (valid after Ready).
func (t *Tunnel) PublicUDPAddr() *net.UDPAddr {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.publicUD
}

// Run connects and reconnects until ctx is cancelled.
func (t *Tunnel) Run(ctx context.Context) {
	backoff := time.Second
	for {
		start := time.Now()
		err := t.connectOnce(ctx)
		if ctx.Err() != nil {
			t.Close()
			return
		}
		if time.Since(start) > time.Minute {
			backoff = time.Second
		}
		t.log.Warn("relay: connection lost, retrying", "relay", t.cfg.Address, "err", err, "in", backoff.String())
		select {
		case <-ctx.Done():
			t.Close()
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, 30*time.Second)
	}
}

func (t *Tunnel) connectOnce(ctx context.Context) error {
	host, port, err := net.SplitHostPort(t.cfg.Address)
	if err != nil {
		return err
	}
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip4", host)
	if err != nil || len(ips) == 0 {
		return fmt.Errorf("resolve %s: %w", host, err)
	}
	ip := ips[0].Unmap()
	dialer := &net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}
	raw, err := dialer.DialContext(ctx, "tcp4", net.JoinHostPort(ip.String(), port))
	if err != nil {
		return err
	}
	want := t.cfg.Key.Fingerprint
	tc := tls.Client(raw, &tls.Config{
		MinVersion:         tls.VersionTLS12,
		InsecureSkipVerify: true, // replaced by the fingerprint pin below
		VerifyPeerCertificate: func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
			if len(rawCerts) == 0 || fingerprint(rawCerts[0]) != want {
				return errors.New("relay certificate fingerprint mismatch (wrong relay key?)")
			}
			return nil
		},
	})
	hctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	err = tc.HandshakeContext(hctx)
	cancel()
	if err != nil {
		raw.Close()
		return err
	}
	sess, err := yamux.Client(tc, yamuxConfig())
	if err != nil {
		tc.Close()
		return err
	}
	defer sess.Close()
	dgram, err := sess.OpenStream()
	if err != nil {
		return err
	}
	dgram.SetDeadline(time.Now().Add(10 * time.Second))
	if err := writeAuth(dgram, t.cfg.Key.Secret); err != nil {
		return err
	}
	status, pubPort, err := readAuthReply(dgram)
	if err != nil {
		return err
	}
	if status != statusOK {
		return errors.New("the relay rejected the key")
	}
	dgram.SetDeadline(time.Time{})

	t.mu.Lock()
	t.dgram, t.sess = dgram, sess
	if t.publicUD == nil {
		t.publicUD = &net.UDPAddr{IP: ip.AsSlice(), Port: int(pubPort)}
	}
	t.mu.Unlock()
	t.readyOne.Do(func() { close(t.ready) })
	t.log.Info("relay: connected", "relay", t.cfg.Address, "public", net.JoinHostPort(ip.String(), fmt.Sprint(pubPort)))

	// Client TCP connections.
	go func() {
		for {
			st, err := sess.AcceptStream()
			if err != nil {
				return
			}
			go func() {
				st.SetReadDeadline(time.Now().Add(10 * time.Second))
				addr, err := readStreamHeader(st)
				st.SetReadDeadline(time.Time{})
				if err != nil {
					st.Close()
					return
				}
				c := &relayedConn{Conn: st, remote: tcpAddr(addr)}
				select {
				case t.incoming <- c:
				case <-t.closed:
					st.Close()
				}
			}()
		}
	}()

	// Client datagrams (until the session ends).
	buf := make([]byte, maxAddrLen+maxDatagram)
	for {
		addr, payload, err := readDatagram(dgram, buf)
		if err != nil {
			t.mu.Lock()
			if t.dgram == dgram {
				t.dgram, t.sess = nil, nil
			}
			t.mu.Unlock()
			return err
		}
		ua, err := parseUDPAddr(addr)
		if err != nil {
			continue
		}
		p := packet{addr: ua, payload: append([]byte(nil), payload...)}
		select {
		case t.packets <- p:
		default: // receiver too slow: drop
		}
	}
}

// Close stops the tunnel (Listener and PacketConn return errors afterwards).
func (t *Tunnel) Close() error {
	t.once.Do(func() {
		close(t.closed)
		t.mu.Lock()
		if t.sess != nil {
			t.sess.Close()
		}
		t.mu.Unlock()
	})
	return nil
}

func fingerprint(der []byte) string {
	sum := sha256.Sum256(der)
	parts := make([]string, len(sum))
	for i, b := range sum {
		parts[i] = fmt.Sprintf("%02x", b)
	}
	return strings.Join(parts, ":")
}

func tcpAddr(s string) net.Addr {
	if ap, err := netip.ParseAddrPort(s); err == nil {
		return net.TCPAddrFromAddrPort(netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port()))
	}
	return &net.TCPAddr{}
}

// relayedConn is a client connection arriving through the relay; RemoteAddr
// is the client's real address (used for bans and logs).
type relayedConn struct {
	net.Conn
	remote net.Addr
}

func (c *relayedConn) RemoteAddr() net.Addr { return c.remote }

// Read and Write report deadline errors as os.ErrDeadlineExceeded. yamux's
// timeout error is not "temporary", and crypto/tls then poisons the TLS
// connection permanently; net/http sets a past read deadline when a
// WebSocket hijacks the connection, which would break every relayed client.
func (c *relayedConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	return n, stdTimeout(err)
}

func (c *relayedConn) Write(b []byte) (int, error) {
	n, err := c.Conn.Write(b)
	return n, stdTimeout(err)
}

func stdTimeout(err error) error {
	if ne, ok := err.(net.Error); ok && ne.Timeout() {
		return os.ErrDeadlineExceeded
	}
	return err
}

// ---- net.Listener ----

// Listener returns the relayed client TCP connections. Closing the listener
// only stops Accept (e.g. http.Server shutdown); the tunnel keeps running.
func (t *Tunnel) Listener() net.Listener {
	return &tunnelListener{t: t, done: make(chan struct{})}
}

type tunnelListener struct {
	t    *Tunnel
	done chan struct{}
	once sync.Once
}

func (l *tunnelListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.t.incoming:
		return c, nil
	case <-l.t.closed:
		return nil, net.ErrClosed
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *tunnelListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}

func (l *tunnelListener) Addr() net.Addr { return &net.TCPAddr{} }

// ---- net.PacketConn ----

// PacketConn returns the relayed client UDP traffic. LocalAddr is the relay's
// public address, so WebRTC advertises it as a candidate.
func (t *Tunnel) PacketConn() net.PacketConn {
	return &tunnelPacketConn{t: t, deadline: make(chan struct{})}
}

type tunnelPacketConn struct {
	t        *Tunnel
	mu       sync.Mutex
	timer    *time.Timer
	deadline chan struct{}
}

func (c *tunnelPacketConn) ReadFrom(b []byte) (int, net.Addr, error) {
	c.mu.Lock()
	dl := c.deadline
	c.mu.Unlock()
	select {
	case p := <-c.t.packets:
		return copy(b, p.payload), p.addr, nil
	case <-c.t.closed:
		return 0, nil, net.ErrClosed
	case <-dl:
		return 0, nil, timeoutError{}
	}
}

func (c *tunnelPacketConn) WriteTo(b []byte, addr net.Addr) (int, error) {
	select {
	case <-c.t.closed:
		return 0, net.ErrClosed
	default:
	}
	c.t.mu.Lock()
	dg := c.t.dgram
	c.t.mu.Unlock()
	if dg == nil {
		return len(b), nil // disconnected: drop like a lossy network
	}
	frame := encodeDatagram(addr.String(), b)
	if _, err := dg.Write(frame); err != nil {
		return len(b), nil
	}
	return len(b), nil
}

func (c *tunnelPacketConn) Close() error { return c.t.Close() }

func (c *tunnelPacketConn) LocalAddr() net.Addr {
	if a := c.t.PublicUDPAddr(); a != nil {
		return a
	}
	return &net.UDPAddr{}
}

func (c *tunnelPacketConn) SetDeadline(t time.Time) error      { return c.SetReadDeadline(t) }
func (c *tunnelPacketConn) SetWriteDeadline(t time.Time) error { return nil }

func (c *tunnelPacketConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.timer != nil {
		c.timer.Stop()
		c.timer = nil
	}
	c.deadline = make(chan struct{})
	if !t.IsZero() {
		ch := c.deadline
		if d := time.Until(t); d <= 0 {
			close(ch)
		} else {
			c.timer = time.AfterFunc(d, func() { close(ch) })
		}
	}
	return nil
}

type timeoutError struct{}

func (timeoutError) Error() string   { return "i/o timeout" }
func (timeoutError) Timeout() bool   { return true }
func (timeoutError) Temporary() bool { return true }
