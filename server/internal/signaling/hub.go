// Package signaling implements the WebSocket JSON API (docs/protocol.md).
package signaling

import (
	"context"
	"encoding/json"
	"log/slog"
	"net"
	"net/http"
	"sort"
	"strings"
	"sync"

	"github.com/gorilla/websocket"

	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/config"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/store"
)

// Deps are the hub's collaborators.
type Deps struct {
	Config      *config.Config
	Store       *store.Store
	Tree        *channels.Tree
	Presence    *channels.Presence
	Perms       *permissions.Registry
	Logger      *slog.Logger
	ServerID    string
	Fingerprint string // own TLS certificate fingerprint
	Version     string
	// SFU forwards media (internal/sfu). Nil disables voice.
	SFU Media
	// OnTokenRedeemed is called (with the hub lock held) after a privilege
	// token was redeemed; used to delete admin-token.txt.
	OnTokenRedeemed func(tokenHash string)
}

// Hub owns all sessions and the shared state. All state mutations happen with
// mu held, which also serialises outgoing events so every client sees them in
// the same order.
type Hub struct {
	d   Deps
	log *slog.Logger

	upgrader websocket.Upgrader
	wg       sync.WaitGroup

	mu       sync.Mutex
	sessions map[int]*session // authenticated sessions by client id
	pending  map[*session]struct{}
	nextID   int
	closing  bool
}

// NewHub creates a hub.
func NewHub(d Deps) *Hub {
	return &Hub{
		d:   d,
		log: d.Logger,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  4096,
			WriteBufferSize: 4096,
			// Authentication is by signature, there are no cookies, so
			// cross-origin connections are harmless (the dev client runs on
			// a different origin).
			CheckOrigin: func(*http.Request) bool { return true },
		},
		sessions: map[int]*session{},
		pending:  map[*session]struct{}{},
	}
}

// ServeHTTP upgrades the request to a WebSocket and runs the session.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.mu.Lock()
	closing := h.closing
	h.mu.Unlock()
	if closing {
		http.Error(w, "server shutting down", http.StatusServiceUnavailable)
		return
	}
	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // upgrader already wrote the HTTP error
	}
	ip, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		ip = r.RemoteAddr
	}
	s := newSession(h, conn, ip)

	h.mu.Lock()
	h.pending[s] = struct{}{}
	h.mu.Unlock()

	h.wg.Add(2)
	go s.writeLoop(&h.wg)
	go func() {
		defer h.wg.Done()
		timedOut := s.readLoop()
		h.mu.Lock()
		if timedOut && s.leaveReason == "" {
			s.leaveReason = "timeout"
		}
		h.removeLocked(s)
		h.mu.Unlock()
		if timedOut {
			s.closeWith(CloseTimeout, "timeout")
		} else {
			s.closeWith(websocket.CloseNormalClosure, "")
		}
	}()
}

// Shutdown notifies all clients, closes their connections and waits for the
// session goroutines (or ctx expiry).
func (h *Hub) Shutdown(ctx context.Context) {
	h.mu.Lock()
	h.closing = true
	for _, s := range h.sessions {
		s.sendMsg(outMsg{T: "disconnect", D: map[string]any{"reason": "server_shutdown", "message": "Server is shutting down"}})
		s.closeWith(websocket.CloseGoingAway, "server shutting down")
	}
	for s := range h.pending {
		s.closeWith(websocket.CloseGoingAway, "server shutting down")
	}
	h.mu.Unlock()

	done := make(chan struct{})
	go func() { h.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-ctx.Done():
	}
}

// ClientCount returns the number of authenticated clients.
func (h *Hub) ClientCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.sessions)
}

// removeLocked removes a session from the hub and tells others. Idempotent.
func (h *Hub) removeLocked(s *session) {
	delete(h.pending, s)
	if s.state != stateAuthed {
		s.state = stateClosed
		return
	}
	s.state = stateClosed
	h.stopScreenLocked(s)
	delete(h.sessions, s.id)
	h.d.Presence.Remove(s.id)
	if h.d.SFU != nil {
		h.d.SFU.RemovePeer(s.id)
	}
	h.syncMediaLocked()
	reason := s.leaveReason
	if reason == "" {
		reason = "disconnect"
	}
	ev := map[string]any{"client_id": s.id, "reason": reason}
	if s.leaveMessage != "" {
		ev["message"] = s.leaveMessage
	}
	if s.leaveBy != 0 {
		ev["by"] = s.leaveBy
	}
	h.broadcastLocked(outMsg{T: "client.left", D: ev}, nil)
	h.log.Info("client disconnected", "client_id", s.id, "uid", s.uid, "nickname", s.nickname, "reason", reason)
}

// broadcastLocked sends m to every authenticated session except `except`.
func (h *Hub) broadcastLocked(m outMsg, except *session) {
	b, err := json.Marshal(m)
	if err != nil {
		h.log.Error("marshal broadcast", "type", m.T, "err", err)
		return
	}
	for _, s := range h.sessions {
		if s != except {
			s.enqueue(b)
		}
	}
}

// sortedSessionsLocked returns authenticated sessions ordered by client id.
func (h *Hub) sortedSessionsLocked() []*session {
	out := make([]*session, 0, len(h.sessions))
	for _, s := range h.sessions {
		out = append(out, s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].id < out[j].id })
	return out
}

func (h *Hub) clientInfoLocked(s *session) clientInfo {
	chID := h.d.Presence.ChannelOf(s.id)
	ch, _ := h.d.Tree.Get(chID)
	tp := h.d.Perms.TalkPower(s.serverGroup, s.channelGroup)
	return clientInfo{
		ClientID:      s.id,
		UID:           s.uid,
		Nickname:      s.nickname,
		ChannelID:     chID,
		ServerGroup:   s.serverGroup,
		ChannelGroup:  s.channelGroup,
		TalkPower:     tp,
		CanTalk:       permissions.CanTalk(tp, ch.NeededTalkPower),
		Muted:         s.muted,
		Deafened:      s.deafened,
		Speaking:      s.speaking,
		Away:          s.away,
		AwayMessage:   s.awayMessage,
		ScreenSharing: s.screen != nil,
		Screen:        s.screen,
	}
}

func (h *Hub) subjectLocked(s *session) permissions.Subject {
	sub := permissions.Subject{ServerGroup: s.serverGroup, ChannelGroups: map[int64]string{}}
	if ch := h.d.Presence.ChannelOf(s.id); ch != 0 && s.channelGroup != "" {
		sub.ChannelGroups[ch] = s.channelGroup
	}
	return sub
}

func (h *Hub) hasLocked(s *session, perm string) bool {
	return h.d.Perms.Has(h.subjectLocked(s), perm)
}

// handler handles one request type. It returns the "ok" payload or an error.
// Notifications (id == 0) get no response.
type handler func(h *Hub, s *session, env envelope) (any, error)

var preAuthHandlers = map[string]handler{
	"hello": (*Hub).handleHello,
	"auth":  (*Hub).handleAuth,
}

var handlers = map[string]handler{
	"channel.join":       (*Hub).handleChannelJoin,
	"client.update":      (*Hub).handleClientUpdate,
	"privilege.redeem":   (*Hub).handlePrivilegeRedeem,
	"voice.speaking":     (*Hub).handleVoiceSpeaking,
	"chat.send":          (*Hub).handleChatSend,
	"chat.history":       (*Hub).handleChatHistory,
	"chat.delete":        (*Hub).handleChatDelete,
	"screen.start":       (*Hub).handleScreenStart,
	"screen.stop":        (*Hub).handleScreenStop,
	"screen.subscribe":   (*Hub).handleScreenSubscribe,
	"screen.unsubscribe": (*Hub).handleScreenUnsubscribe,
	"screen.quality":     (*Hub).handleScreenQuality,
	"screen.keyframe":    (*Hub).handleScreenKeyframe,
}

// Messages that never change routing state (no media resync afterwards).
var noMediaSync = map[string]bool{"voice.speaking": true, "chat.send": true, "chat.history": true, "chat.delete": true, "screen.keyframe": true}

func (h *Hub) dispatch(s *session, env envelope) {
	if env.T == "ping" {
		s.sendMsg(outMsg{T: "pong"})
		return
	}
	if strings.HasPrefix(env.T, "rtc.") {
		// WebRTC negotiation runs without the hub lock: it only touches this
		// client's PeerConnection. The read loop serialises a client's messages.
		if env.ID == 0 && s.isAuthed() {
			h.handleRTC(s, env)
		} else if env.ID != 0 {
			s.replyErr(env.ID, perr(CodeBadRequest, "%s is a notification", env.T))
		}
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if s.state == stateClosed {
		return
	}
	var fn handler
	if s.state != stateAuthed {
		fn = preAuthHandlers[env.T]
		if fn == nil {
			if env.ID != 0 {
				s.replyErr(env.ID, perr(CodeNotAuthenticated, "handshake not completed"))
			}
			return
		}
	} else {
		fn = handlers[env.T]
		if fn == nil {
			if env.ID != 0 {
				s.replyErr(env.ID, perr(CodeUnknownType, "unknown message type %q", env.T))
			}
			return
		}
	}
	res, err := fn(h, s, env)
	if s.state == stateAuthed && !noMediaSync[env.T] {
		h.syncMediaLocked()
	}
	if env.ID == 0 {
		return
	}
	if err != nil {
		pe, ok := err.(*protoError)
		if !ok {
			h.log.Error("request failed", "type", env.T, "client_id", s.id, "err", err)
			pe = perr(CodeInternal, "internal server error")
		}
		s.replyErr(env.ID, pe)
		return
	}
	if res == handled {
		return
	}
	s.reply(env.ID, "ok", res)
}

// handled is returned by handlers that already sent their own response.
var handled = &struct{}{}

func decode(env envelope, v any) error {
	if len(env.D) == 0 {
		env.D = []byte("{}")
	}
	if err := json.Unmarshal(env.D, v); err != nil {
		return perr(CodeBadRequest, "invalid payload: %v", err)
	}
	return nil
}
