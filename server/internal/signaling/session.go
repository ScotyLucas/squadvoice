package signaling

import (
	"encoding/json"
	"errors"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/sfu"
)

const (
	maxFrameSize      = 64 << 10
	handshakeTimeout  = 10 * time.Second
	idleTimeout       = 45 * time.Second
	writeTimeout      = 10 * time.Second
	pingInterval      = 20 * time.Second
	sendQueueSize     = 512
	maxInvalidFrames  = 10
	rateBurst         = 30
	rateSustained     = 10 // per second
	maxRateViolations = 50
)

type sessionState int

const (
	stateNew sessionState = iota
	stateChallenged
	stateAuthed
	stateClosed
)

// session is one WebSocket connection. Fields below "guarded by hub.mu"
// may only be touched with the hub lock held.
type session struct {
	hub  *Hub
	conn *websocket.Conn
	ip   string

	send      chan []byte
	done      chan struct{}
	closeOnce sync.Once
	closeCode int
	closeText string

	// guarded by hub.mu
	state        sessionState
	challenge    *auth.Challenge
	helloNick    string
	id           int
	uid          string
	publicKey    string
	nickname     string
	serverGroup  string
	channelGroup string
	muted        bool
	deafened     bool
	speaking     bool
	away         bool
	awayMessage  string
	unlocked     map[int64]bool          // channels this session may read (joined with password)
	video        map[string]*videoInfo   // own active videos by kind (screen, camera)
	watching     map[sfu.VideoKey]string // videos watched -> quality
	leaveReason  string
	leaveBy      int
	leaveMessage string

	// owned by the read loop
	invalidFrames  int
	tokens         float64
	lastRefill     time.Time
	rateViolations int
	speakBucket    bucket
	rtcBucket      bucket
	chatBucket     bucket // chat.send: 5 per 5 s (§1.4)
}

// bucket is a simple token bucket owned by the read loop.
type bucket struct {
	tokens, burst, rate float64
	last                time.Time
}

func newBucket(burst, perSecond float64) bucket {
	return bucket{tokens: burst, burst: burst, rate: perSecond, last: time.Now()}
}

func (b *bucket) take() bool {
	now := time.Now()
	b.tokens = min(b.burst, b.tokens+now.Sub(b.last).Seconds()*b.rate)
	b.last = now
	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func newSession(h *Hub, conn *websocket.Conn, ip string) *session {
	return &session{
		hub:         h,
		conn:        conn,
		ip:          ip,
		send:        make(chan []byte, sendQueueSize),
		done:        make(chan struct{}),
		unlocked:    map[int64]bool{},
		video:       map[string]*videoInfo{},
		watching:    map[sfu.VideoKey]string{},
		tokens:      rateBurst,
		lastRefill:  time.Now(),
		speakBucket: newBucket(20, 20),
		rtcBucket:   newBucket(200, 50),
		chatBucket:  newBucket(5, 1),
	}
}

// enqueue queues a pre-encoded frame. A client whose queue is full is
// disconnected (slow consumer) rather than blocking the hub.
func (s *session) enqueue(b []byte) {
	select {
	case <-s.done:
	case s.send <- b:
	default:
		s.hub.log.Warn("send queue full, disconnecting", "client_id", s.id, "ip", s.ip)
		s.closeWith(CloseProtocolError, "send queue overflow")
	}
}

func (s *session) sendMsg(m outMsg) {
	b, err := json.Marshal(m)
	if err != nil {
		s.hub.log.Error("marshal outgoing message", "type", m.T, "err", err)
		return
	}
	s.enqueue(b)
}

func (s *session) reply(re int64, t string, d any) { s.sendMsg(outMsg{T: t, Re: re, D: d}) }

func (s *session) replyErr(re int64, e *protoError) {
	s.sendMsg(outMsg{T: "error", Re: re, D: e.payload()})
}

// closeWith asks the writer to flush queued frames, send a close frame and
// close the connection. Safe to call multiple times and with the hub lock held.
func (s *session) closeWith(code int, text string) {
	s.closeOnce.Do(func() {
		s.closeCode, s.closeText = code, text
		close(s.done)
	})
}

// allow implements the per-connection token bucket.
func (s *session) allow() bool {
	now := time.Now()
	s.tokens += now.Sub(s.lastRefill).Seconds() * rateSustained
	if s.tokens > rateBurst {
		s.tokens = rateBurst
	}
	s.lastRefill = now
	if s.tokens < 1 {
		s.rateViolations++
		return false
	}
	s.tokens--
	if s.rateViolations > 0 {
		s.rateViolations--
	}
	return true
}

func (s *session) writeLoop(wg *sync.WaitGroup) {
	defer wg.Done()
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()
	defer s.conn.Close()
	write := func(b []byte) error {
		s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		return s.conn.WriteMessage(websocket.TextMessage, b)
	}
	for {
		select {
		case b := <-s.send:
			if err := write(b); err != nil {
				s.closeWith(websocket.CloseAbnormalClosure, "")
				return
			}
		case <-ticker.C:
			s.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if err := s.conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				s.closeWith(websocket.CloseAbnormalClosure, "")
				return
			}
		case <-s.done:
			// Flush what is queued (e.g. an error or disconnect notice), then close.
			for {
				select {
				case b := <-s.send:
					if write(b) != nil {
						return
					}
					continue
				default:
				}
				break
			}
			if s.closeCode != websocket.CloseAbnormalClosure {
				msg := websocket.FormatCloseMessage(s.closeCode, s.closeText)
				s.conn.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
			}
			return
		}
	}
}

func (s *session) readLoop() (timedOut bool) {
	s.conn.SetReadLimit(maxFrameSize)
	s.conn.SetReadDeadline(time.Now().Add(handshakeTimeout))
	s.conn.SetPongHandler(func(string) error {
		if s.isAuthed() {
			s.conn.SetReadDeadline(time.Now().Add(idleTimeout))
		}
		return nil
	})
	for {
		mt, data, err := s.conn.ReadMessage()
		if err != nil {
			var ne net.Error
			if errors.As(err, &ne) && ne.Timeout() {
				return true
			}
			if errors.Is(err, websocket.ErrReadLimit) {
				s.closeWith(websocket.CloseMessageTooBig, "frame too large")
			}
			return false
		}
		if s.isAuthed() {
			s.conn.SetReadDeadline(time.Now().Add(idleTimeout))
		}
		if mt != websocket.TextMessage {
			s.closeWith(CloseProtocolError, "binary frames not supported")
			return false
		}
		var env envelope
		if err := json.Unmarshal(data, &env); err != nil || env.T == "" {
			s.invalidFrames++
			if s.invalidFrames > maxInvalidFrames {
				s.closeWith(CloseProtocolError, "too many invalid messages")
				return false
			}
			s.replyErr(env.ID, perr(CodeBadRequest, "malformed message"))
			continue
		}
		// High-frequency notifications have their own limits and are
		// dropped silently (docs/protocol.md §1.4).
		if env.ID == 0 && env.T == "voice.speaking" {
			if s.speakBucket.take() {
				s.hub.dispatch(s, env)
			}
			continue
		}
		if env.ID == 0 && (strings.HasPrefix(env.T, "rtc.") || strings.HasSuffix(env.T, ".keyframe")) {
			if s.rtcBucket.take() {
				s.hub.dispatch(s, env)
			}
			continue
		}
		if !s.allow() {
			if s.rateViolations > maxRateViolations {
				s.closeWith(CloseProtocolError, "rate limit exceeded")
				return false
			}
			if env.ID != 0 {
				e := perr(CodeRateLimited, "too many requests")
				e.Extra = map[string]any{"retry_after_ms": 1000 / rateSustained}
				s.replyErr(env.ID, e)
			}
			continue
		}
		s.hub.dispatch(s, env)
		select {
		case <-s.done:
			return false
		default:
		}
	}
}

func (s *session) isAuthed() bool {
	s.hub.mu.Lock()
	defer s.hub.mu.Unlock()
	return s.state == stateAuthed
}
