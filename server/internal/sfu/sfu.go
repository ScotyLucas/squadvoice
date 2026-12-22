// Package sfu is the WebRTC selective forwarding unit (docs/protocol.md §7).
//
// Every client has exactly one PeerConnection to the server. The client
// publishes its microphone; the SFU forwards each publisher's audio to the
// subscribers the signaling hub routes it to (everyone else in the same
// channel who is not deafened). All media uses one UDP port (ICE UDP mux) and
// the server is ICE-lite.
//
// Locking: SFU.mu guards the peer table and the desired routing state;
// peer.neg guards one PeerConnection's negotiation state and every mutation
// of that PeerConnection. Lock order is SFU.mu → peer.neg. The SFU never calls
// back into the signaling hub except through the non-blocking Sender.
package sfu

import (
	"fmt"
	"log/slog"
	"maps"
	"net"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/sdp/v3"
	"github.com/pion/webrtc/v4"

	"squadvoice/server/internal/netutil"
)

// Sender delivers a signaling message to one client. It must not block.
type Sender func(t string, d any)

// Config configures the SFU.
type Config struct {
	// BindAddress is the local IPv4 address for the media socket ("" = all).
	BindAddress string
	// Port is the single UDP port for all media.
	Port int
	// PublicIP, when set, is advertised in addition to the local addresses.
	PublicIP string
	Logger   *slog.Logger
}

// State is the desired media routing, computed by the signaling hub.
type State struct {
	// Audio maps a subscriber to the publishers whose audio it receives.
	Audio map[int][]int
	// Allowed says whose audio may be forwarded at all (not muted, talk power).
	Allowed map[int]bool
	// Video maps a subscriber to the videos (screen shares, cameras) it
	// watches and the requested quality ("high", "medium", "low", "auto").
	Video map[int]map[VideoKey]string
}

// Video kinds.
const (
	KindScreen = "screen"
	KindCamera = "camera"
)

// ValidVideoKind reports whether k is a video kind.
func ValidVideoKind(k string) bool { return k == KindScreen || k == KindCamera }

// VideoKey identifies one published video: whose and which kind.
type VideoKey struct {
	Pub  int
	Kind string
}

func (st State) normalized() State {
	out := State{Audio: map[int][]int{}, Video: map[int]map[VideoKey]string{}}
	for sub, pubs := range st.Audio {
		ps := slices.Clone(pubs)
		slices.Sort(ps)
		if ps = slices.Compact(ps); len(ps) > 0 {
			out.Audio[sub] = ps
		}
	}
	for sub, m := range st.Video {
		if len(m) > 0 {
			out.Video[sub] = maps.Clone(m)
		}
	}
	return out
}

func (st State) equalRoutes(o State) bool {
	return maps.EqualFunc(st.Audio, o.Audio, slices.Equal) &&
		maps.EqualFunc(st.Video, o.Video, func(a, b map[VideoKey]string) bool { return maps.Equal(a, b) })
}

// Track describes one track forwarded to a client (media.tracks event).
type Track struct {
	StreamID string `json:"stream_id"`
	ClientID int    `json:"client_id"`
	Kind     string `json:"kind"`
}

const (
	gatherTimeout = 3 * time.Second
	opusFmtp      = "minptime=10;useinbandfec=1;usedtx=1"
)

// SFU is the media server.
type SFU struct {
	log  *slog.Logger
	conn net.PacketConn
	port int

	apiMu    sync.RWMutex
	api      *webrtc.API
	publicIP string
	mux      ice.UDPMux // baseMux, or baseMux + relay mux
	baseMux  ice.UDPMux // the local UDP media port

	mu      sync.Mutex
	peers   map[int]*peer
	desired State
	closed  bool
	kick    chan struct{}
	done    chan struct{}
	workers sync.WaitGroup
}

// New opens the media UDP port and starts the SFU.
func New(cfg Config) (*SFU, error) {
	addr := net.JoinHostPort(cfg.BindAddress, strconv.Itoa(cfg.Port))
	conn, err := net.ListenPacket("udp4", addr)
	if err != nil {
		return nil, fmt.Errorf("listen on UDP %s: %w", addr, err)
	}
	s := &SFU{
		log:     cfg.Logger,
		conn:    conn,
		port:    conn.LocalAddr().(*net.UDPAddr).Port,
		peers:   map[int]*peer{},
		desired: State{}.normalized(),
		kick:    make(chan struct{}, 1),
		done:    make(chan struct{}),
	}
	mux := webrtc.NewICEUDPMux(slogFactory{cfg.Logger}.NewLogger("udpmux"), conn)
	s.mux, s.baseMux = mux, mux
	api, err := s.buildAPI(mux, cfg.PublicIP)
	if err != nil {
		mux.Close()
		conn.Close()
		return nil, err
	}
	s.api, s.publicIP = api, cfg.PublicIP
	s.workers.Add(1)
	go s.worker()
	return s, nil
}

// Port returns the UDP media port.
func (s *SFU) Port() int { return s.port }

// LocalAddr returns the bound media socket address.
func (s *SFU) LocalAddr() net.Addr { return s.conn.LocalAddr() }

func (s *SFU) buildAPI(mux ice.UDPMux, publicIP string) (*webrtc.API, error) {
	m := &webrtc.MediaEngine{}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2, SDPFmtpLine: opusFmtp,
		},
		PayloadType: 111,
	}, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}
	// Screen sharing: VP8 with simulcast (rid) support.
	videoFB := []webrtc.RTCPFeedback{{Type: "nack"}, {Type: "nack", Parameter: "pli"}, {Type: "ccm", Parameter: "fir"}}
	if err := m.RegisterCodec(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000, RTCPFeedback: videoFB},
		PayloadType:        96,
	}, webrtc.RTPCodecTypeVideo); err != nil {
		return nil, err
	}
	for _, uri := range []string{sdp.SDESMidURI, sdp.SDESRTPStreamIDURI, sdp.SDESRepairRTPStreamIDURI} {
		if err := m.RegisterHeaderExtension(webrtc.RTPHeaderExtensionCapability{URI: uri}, webrtc.RTPCodecTypeVideo); err != nil {
			return nil, err
		}
	}
	ir := &interceptor.Registry{}
	if err := webrtc.RegisterDefaultInterceptors(m, ir); err != nil {
		return nil, err
	}

	se := webrtc.SettingEngine{LoggerFactory: slogFactory{s.log}}
	se.SetLite(true)
	// An ICE-lite server learns client addresses from their connectivity
	// checks, so it never needs to resolve mDNS (.local) candidates.
	se.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	se.SetICEUDPMux(mux)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetIncludeLoopbackCandidate(true)
	se.SetICETimeouts(5*time.Second, 20*time.Second, 2*time.Second)
	if publicIP != "" {
		rule := webrtc.ICEAddressRewriteRule{
			External:        []string{publicIP},
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteAppend,
		}
		// Attach the public address to the primary LAN address only, so it
		// is advertised once (the router forwards it to that address).
		if lan := netutil.PrimaryLANIP(); lan != "" {
			rule.Local = lan
		}
		if err := se.SetICEAddressRewriteRules(rule); err != nil {
			return nil, err
		}
	}
	return webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithInterceptorRegistry(ir), webrtc.WithSettingEngine(se)), nil
}

// SetPublicIP changes the advertised public address for new connections
// (e.g. once UPnP discovered it). Existing connections keep their candidates.
func (s *SFU) SetPublicIP(ip string) error {
	s.apiMu.Lock()
	defer s.apiMu.Unlock()
	if ip == s.publicIP {
		return nil
	}
	api, err := s.buildAPI(s.mux, ip)
	if err != nil {
		return err
	}
	s.api, s.publicIP = api, ip
	return nil
}

// AttachRelay adds the relay's media path (internal/relay): candidates with
// the relay's public address are advertised in addition to the local ones.
// Applies to connections created afterwards.
func (s *SFU) AttachRelay(pc net.PacketConn) error {
	s.apiMu.Lock()
	defer s.apiMu.Unlock()
	relayMux := webrtc.NewICEUDPMux(slogFactory{s.log}.NewLogger("relaymux"), pc)
	multi := ice.NewMultiUDPMuxDefault(s.baseMux, relayMux)
	api, err := s.buildAPI(multi, s.publicIP)
	if err != nil {
		relayMux.Close()
		return err
	}
	s.mux, s.api = multi, api
	return nil
}

// PublicIP returns the advertised public address ("" if none).
func (s *SFU) PublicIP() string {
	s.apiMu.RLock()
	defer s.apiMu.RUnlock()
	return s.publicIP
}

// Close shuts down all connections and the media socket.
func (s *SFU) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	peers := slices.Collect(maps.Values(s.peers))
	s.peers = map[int]*peer{}
	close(s.done)
	s.mu.Unlock()
	s.workers.Wait()
	for _, p := range peers {
		p.close()
	}
	s.mux.Close()
	s.conn.Close()
}
