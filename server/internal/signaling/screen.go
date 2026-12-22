package signaling

import (
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/sfu"
)

// screenInfo describes an active screen share (docs/protocol.md §8).
type screenInfo struct {
	Simulcast bool `json:"simulcast"`
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	FPS       int  `json:"fps"`
}

type screenStartReq struct {
	Simulcast bool `json:"simulcast"`
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	FPS       int  `json:"fps"`
}

type screenTargetReq struct {
	ClientID int    `json:"client_id"`
	Quality  string `json:"quality"`
}

func (h *Hub) handleScreenStart(s *session, env envelope) (any, error) {
	var req screenStartReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if s.screen != nil {
		return nil, perr(CodeInvalidState, "already sharing a screen")
	}
	ch := h.d.Presence.ChannelOf(s.id)
	ok, err := h.hasInChannelLocked(s, permissions.ScreenShare, ch)
	if err != nil {
		return nil, err
	}
	if !ok {
		e := perr(CodeNoPermission, "you may not share your screen")
		e.Extra = map[string]any{"permission": permissions.ScreenShare}
		return nil, e
	}
	if req.Width < 1 || req.Width > 7680 || req.Height < 1 || req.Height > 4320 || req.FPS < 1 || req.FPS > 60 {
		return nil, perr(CodeBadRequest, "invalid width/height/fps")
	}
	info := screenInfo(req)
	s.screen = &info
	h.broadcastLocked(outMsg{T: "screen.started", D: map[string]any{
		"client_id": s.id, "channel_id": ch, "simulcast": info.Simulcast,
		"width": info.Width, "height": info.Height, "fps": info.FPS,
	}}, nil)
	h.log.Info("screen share started", "client_id", s.id, "channel_id", ch, "width", info.Width, "height", info.Height, "fps", info.FPS, "simulcast", info.Simulcast)
	return struct{}{}, nil
}

func (h *Hub) handleScreenStop(s *session, env envelope) (any, error) {
	if s.screen == nil {
		return nil, perr(CodeInvalidState, "not sharing a screen")
	}
	h.stopScreenLocked(s)
	return struct{}{}, nil
}

// stopScreenLocked ends s's share: viewers are unsubscribed, everyone is told.
func (h *Hub) stopScreenLocked(s *session) {
	if s.screen == nil {
		return
	}
	s.screen = nil
	for _, o := range h.sessions {
		delete(o.screenSubs, s.id)
	}
	h.broadcastLocked(outMsg{T: "screen.stopped", D: map[string]any{"client_id": s.id}}, nil)
	h.log.Info("screen share stopped", "client_id", s.id)
}

// sharerLocked resolves a screen share s may watch.
func (h *Hub) sharerLocked(s *session, id int) (*session, error) {
	o := h.sessions[id]
	if o == nil || o.screen == nil || o == s {
		return nil, perr(CodeNotFound, "client %d is not sharing a screen", id)
	}
	if h.d.Presence.ChannelOf(o.id) != h.d.Presence.ChannelOf(s.id) {
		return nil, perr(CodeInvalidState, "the screen share is in another channel")
	}
	return o, nil
}

func quality(q string) (string, error) {
	if q == "" {
		return sfu.QualityAuto, nil
	}
	if !sfu.ValidQuality(q) {
		return "", perr(CodeBadRequest, "quality must be high, medium, low or auto")
	}
	return q, nil
}

func (h *Hub) handleScreenSubscribe(s *session, env envelope) (any, error) {
	var req screenTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	q, err := quality(req.Quality)
	if err != nil {
		return nil, err
	}
	o, err := h.sharerLocked(s, req.ClientID)
	if err != nil {
		return nil, err
	}
	s.screenSubs[o.id] = q
	return struct{}{}, nil
}

func (h *Hub) handleScreenUnsubscribe(s *session, env envelope) (any, error) {
	var req screenTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if _, ok := s.screenSubs[req.ClientID]; !ok {
		return nil, perr(CodeInvalidState, "not watching client %d", req.ClientID)
	}
	delete(s.screenSubs, req.ClientID)
	return struct{}{}, nil
}

func (h *Hub) handleScreenQuality(s *session, env envelope) (any, error) {
	var req screenTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	q, err := quality(req.Quality)
	if err != nil {
		return nil, err
	}
	if _, ok := s.screenSubs[req.ClientID]; !ok {
		return nil, perr(CodeInvalidState, "not watching client %d", req.ClientID)
	}
	s.screenSubs[req.ClientID] = q
	return struct{}{}, nil
}

// handleScreenKeyframe: a viewer's decoder needs a keyframe (notification).
func (h *Hub) handleScreenKeyframe(s *session, env envelope) (any, error) {
	var req screenTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if _, ok := s.screenSubs[req.ClientID]; ok && h.d.SFU != nil {
		h.d.SFU.RequestKeyframe(s.id, req.ClientID)
	}
	return nil, nil
}
