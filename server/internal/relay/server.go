package relay

import (
	"context"
	"crypto/subtle"
	"crypto/tls"
	"errors"
	"io"
	"log/slog"
	"net"
	"strconv"
	"sync"
	"time"

	"github.com/hashicorp/yamux"
)

// ServerConfig configures the relay (the public side).
type ServerConfig struct {
	BindAddress string
	PublicPort  int // clients: TCP signaling and UDP media on this number
	ControlPort int // the home server connects here
	Cert        tls.Certificate
	Secret      []byte
	Logger      *slog.Logger
}

// Server is the relay running on a publicly reachable host.
type Server struct {
	cfg ServerConfig
	log *slog.Logger

	tcpLn   net.Listener
	udp     net.PacketConn
	control net.Listener

	mu   sync.Mutex
	home *homeLink

	wg sync.WaitGroup
}

// homeLink is the tunnel to the connected home server.
type homeLink struct {
	sess  *yamux.Session
	dgram net.Conn
	out   chan []byte // encoded datagram frames to the home server
	done  chan struct{}
	once  sync.Once
}

func (h *homeLink) close() {
	h.once.Do(func() {
		close(h.done)
		h.sess.Close()
	})
}

func yamuxConfig() *yamux.Config {
	c := yamux.DefaultConfig()
	c.KeepAliveInterval = 15 * time.Second
	c.ConnectionWriteTimeout = 10 * time.Second
	c.LogOutput = io.Discard
	c.MaxStreamWindowSize = 1 << 20
	return c
}

// NewServer opens the public and control ports.
func NewServer(cfg ServerConfig) (*Server, error) {
	pub := net.JoinHostPort(cfg.BindAddress, strconv.Itoa(cfg.PublicPort))
	ctl := net.JoinHostPort(cfg.BindAddress, strconv.Itoa(cfg.ControlPort))
	tcpLn, err := net.Listen("tcp", pub)
	if err != nil {
		return nil, err
	}
	udp, err := net.ListenPacket("udp", pub)
	if err != nil {
		tcpLn.Close()
		return nil, err
	}
	control, err := tls.Listen("tcp", ctl, &tls.Config{Certificates: []tls.Certificate{cfg.Cert}, MinVersion: tls.VersionTLS12})
	if err != nil {
		tcpLn.Close()
		udp.Close()
		return nil, err
	}
	return &Server{cfg: cfg, log: cfg.Logger, tcpLn: tcpLn, udp: udp, control: control}, nil
}

// PublicAddr / ControlAddr return the bound addresses.
func (s *Server) PublicAddr() net.Addr  { return s.tcpLn.Addr() }
func (s *Server) ControlAddr() net.Addr { return s.control.Addr() }

// Run serves until ctx is cancelled.
func (s *Server) Run(ctx context.Context) {
	s.wg.Add(3)
	go s.acceptControl()
	go s.acceptClients()
	go s.readUDP()
	<-ctx.Done()
	s.control.Close()
	s.tcpLn.Close()
	s.udp.Close()
	s.mu.Lock()
	if s.home != nil {
		s.home.close()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// HomeConnected reports whether a home server is attached.
func (s *Server) HomeConnected() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.home != nil
}

func (s *Server) currentHome() *homeLink {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.home
}

func (s *Server) acceptControl() {
	defer s.wg.Done()
	for {
		conn, err := s.control.Accept()
		if err != nil {
			return
		}
		go s.handleHome(conn)
	}
}

func (s *Server) handleHome(conn net.Conn) {
	conn.SetDeadline(time.Now().Add(15 * time.Second))
	sess, err := yamux.Server(conn, yamuxConfig())
	if err != nil {
		conn.Close()
		return
	}
	dgram, err := sess.AcceptStream()
	if err != nil {
		sess.Close()
		return
	}
	secret, err := readAuth(dgram)
	if err != nil || subtle.ConstantTimeCompare(secret, s.cfg.Secret) != 1 {
		s.log.Warn("relay: rejected a home server with a wrong key", "remote", conn.RemoteAddr().String())
		writeAuthReply(dgram, statusBadAuth, 0)
		time.Sleep(200 * time.Millisecond)
		sess.Close()
		return
	}
	if err := writeAuthReply(dgram, statusOK, uint16(s.cfg.PublicPort)); err != nil {
		sess.Close()
		return
	}
	conn.SetDeadline(time.Time{})

	h := &homeLink{sess: sess, dgram: dgram, out: make(chan []byte, 1024), done: make(chan struct{})}
	s.mu.Lock()
	old := s.home
	s.home = h
	s.mu.Unlock()
	if old != nil {
		old.close() // a reconnecting home server replaces the old link
	}
	s.log.Info("relay: home server connected", "remote", conn.RemoteAddr().String())

	// Datagrams to the home server.
	go func() {
		for {
			select {
			case <-h.done:
				return
			case f := <-h.out:
				if _, err := dgram.Write(f); err != nil {
					h.close()
					return
				}
			}
		}
	}()
	// Datagrams from the home server to clients.
	buf := make([]byte, maxAddrLen+maxDatagram)
	for {
		addr, payload, err := readDatagram(dgram, buf)
		if err != nil {
			break
		}
		if ua, err := parseUDPAddr(addr); err == nil {
			s.udp.WriteTo(payload, ua)
		}
	}
	h.close()
	s.mu.Lock()
	if s.home == h {
		s.home = nil
	}
	s.mu.Unlock()
	s.log.Info("relay: home server disconnected")
}

func (s *Server) acceptClients() {
	defer s.wg.Done()
	for {
		c, err := s.tcpLn.Accept()
		if err != nil {
			return
		}
		go s.handleClient(c)
	}
}

func (s *Server) handleClient(c net.Conn) {
	h := s.currentHome()
	if h == nil {
		c.Close() // the home server is offline
		return
	}
	st, err := h.sess.OpenStream()
	if err != nil {
		c.Close()
		return
	}
	if err := writeStreamHeader(st, c.RemoteAddr().String()); err != nil {
		c.Close()
		st.Close()
		return
	}
	pipe(c, st)
}

// pipe copies both ways and closes both when either side ends.
func pipe(a, b net.Conn) {
	done := make(chan struct{}, 2)
	cp := func(dst, src net.Conn) {
		io.Copy(dst, src)
		done <- struct{}{}
	}
	go cp(a, b)
	go cp(b, a)
	<-done
	a.Close()
	b.Close()
	<-done
}

func (s *Server) readUDP() {
	defer s.wg.Done()
	buf := make([]byte, 2048)
	for {
		n, addr, err := s.udp.ReadFrom(buf)
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return
			}
			continue
		}
		h := s.currentHome()
		if h == nil || n > maxDatagram {
			continue
		}
		frame := encodeDatagram(addr.String(), buf[:n])
		select {
		case h.out <- frame:
		default: // tunnel congested: drop (it's real-time media)
		}
	}
}

func encodeDatagram(addr string, payload []byte) []byte {
	var b sliceWriter
	writeDatagram(&b, addr, payload)
	return b
}

type sliceWriter []byte

func (w *sliceWriter) Write(p []byte) (int, error) {
	*w = append(*w, p...)
	return len(p), nil
}
