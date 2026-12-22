package signaling

import (
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/sfu"
)

// Video: screen sharing (docs/protocol.md §8) and cameras (§8a). Both kinds
// work the same way: a client publishes, others in the same channel
// subscribe with a quality; the messages are "<kind>.start", "<kind>.stop",
// "<kind>.subscribe", ... with kind = "screen" or "camera".

// videoInfo describes an active screen share or camera.
type videoInfo struct {
	Simulcast bool `json:"simulcast"`
	Width     int  `json:"width"`
	Height    int  `json:"height"`
	FPS       int  `json:"fps"`
}

// screenInfo is kept as an alias for readability where only screens matter.
type screenInfo = videoInfo

type videoStartReq struct {
	Simulcast bool   `json:"simulcast"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	FPS       int    `json:"fps"`
	StreamID  string `json:"stream_id"` // msid stream id of the client's video track
}

type videoTargetReq struct {
	ClientID int    `json:"client_id"`
	Quality  string `json:"quality"`
}

var videoPermission = map[string]string{
	sfu.KindScreen: permissions.ScreenShare,
	sfu.KindCamera: permissions.CameraShare,
}

func videoHandlers(kind string) map[string]handler {
	return map[string]handler{
		kind + ".start":       func(h *Hub, s *session, env envelope) (any, error) { return h.handleVideoStart(kind, s, env) },
		kind + ".stop":        func(h *Hub, s *session, env envelope) (any, error) { return h.handleVideoStop(kind, s) },
		kind + ".subscribe":   func(h *Hub, s *session, env envelope) (any, error) { return h.handleVideoSubscribe(kind, s, env) },
		kind + ".unsubscribe": func(h *Hub, s *session, env envelope) (any, error) { return h.handleVideoUnsubscribe(kind, s, env) },
		kind + ".quality":     func(h *Hub, s *session, env envelope) (any, error) { return h.handleVideoQuality(kind, s, env) },
		kind + ".keyframe":    func(h *Hub, s *session, env envelope) (any, error) { return h.handleVideoKeyframe(kind, s, env) },
	}
}

func init() {
	for _, kind := range []string{sfu.KindScreen, sfu.KindCamera} {
		for k, v := range videoHandlers(kind) {
			handlers[k] = v
		}
		noMediaSync[kind+".keyframe"] = true
	}
}

func (h *Hub) handleVideoStart(kind string, s *session, env envelope) (any, error) {
	var req videoStartReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if s.video[kind] != nil {
		return nil, perr(CodeInvalidState, "already sharing a %s", kind)
	}
	ch := h.d.Presence.ChannelOf(s.id)
	perm := videoPermission[kind]
	ok, err := h.hasInChannelLocked(s, perm, ch)
	if err != nil {
		return nil, err
	}
	if !ok {
		e := perr(CodeNoPermission, "you may not share your %s", kind)
		e.Extra = map[string]any{"permission": perm}
		return nil, e
	}
	if req.Width < 1 || req.Width > 7680 || req.Height < 1 || req.Height > 4320 || req.FPS < 1 || req.FPS > 60 {
		return nil, perr(CodeBadRequest, "invalid width/height/fps")
	}
	if len(req.StreamID) > 128 {
		return nil, perr(CodeBadRequest, "stream_id too long")
	}
	if h.d.SFU != nil && req.StreamID != "" {
		h.d.SFU.SetVideoKind(s.id, req.StreamID, kind)
	}
	info := videoInfo{Simulcast: req.Simulcast, Width: req.Width, Height: req.Height, FPS: req.FPS}
	s.video[kind] = &info
	h.broadcastLocked(outMsg{T: kind + ".started", D: map[string]any{
		"client_id": s.id, "channel_id": ch, "simulcast": info.Simulcast,
		"width": info.Width, "height": info.Height, "fps": info.FPS,
	}}, nil)
	h.log.Info(kind+" started", "client_id", s.id, "channel_id", ch, "width", info.Width, "height", info.Height, "fps", info.FPS, "simulcast", info.Simulcast)
	return struct{}{}, nil
}

func (h *Hub) handleVideoStop(kind string, s *session) (any, error) {
	if s.video[kind] == nil {
		return nil, perr(CodeInvalidState, "not sharing a %s", kind)
	}
	h.stopVideoLocked(s, kind)
	return struct{}{}, nil
}

// stopVideoLocked ends one of s's videos: viewers are unsubscribed, everyone is told.
func (h *Hub) stopVideoLocked(s *session, kind string) {
	if s.video[kind] == nil {
		return
	}
	delete(s.video, kind)
	key := sfu.VideoKey{Pub: s.id, Kind: kind}
	for _, o := range h.sessions {
		delete(o.watching, key)
	}
	h.broadcastLocked(outMsg{T: kind + ".stopped", D: map[string]any{"client_id": s.id}}, nil)
	h.log.Info(kind+" stopped", "client_id", s.id)
}

// stopAllVideoLocked ends all of s's videos (channel change, disconnect).
func (h *Hub) stopAllVideoLocked(s *session) {
	for _, kind := range []string{sfu.KindScreen, sfu.KindCamera} {
		h.stopVideoLocked(s, kind)
	}
}

// publisherLocked resolves a video s may watch.
func (h *Hub) publisherLocked(kind string, s *session, id int) (*session, error) {
	o := h.sessions[id]
	if o == nil || o.video[kind] == nil || o == s {
		return nil, perr(CodeNotFound, "client %d is not sharing a %s", id, kind)
	}
	if h.d.Presence.ChannelOf(o.id) != h.d.Presence.ChannelOf(s.id) {
		return nil, perr(CodeInvalidState, "the %s is in another channel", kind)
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

func (h *Hub) handleVideoSubscribe(kind string, s *session, env envelope) (any, error) {
	var req videoTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	q, err := quality(req.Quality)
	if err != nil {
		return nil, err
	}
	o, err := h.publisherLocked(kind, s, req.ClientID)
	if err != nil {
		return nil, err
	}
	s.watching[sfu.VideoKey{Pub: o.id, Kind: kind}] = q
	return struct{}{}, nil
}

func (h *Hub) handleVideoUnsubscribe(kind string, s *session, env envelope) (any, error) {
	var req videoTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	key := sfu.VideoKey{Pub: req.ClientID, Kind: kind}
	if _, ok := s.watching[key]; !ok {
		return nil, perr(CodeInvalidState, "not watching %s of client %d", kind, req.ClientID)
	}
	delete(s.watching, key)
	return struct{}{}, nil
}

func (h *Hub) handleVideoQuality(kind string, s *session, env envelope) (any, error) {
	var req videoTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	q, err := quality(req.Quality)
	if err != nil {
		return nil, err
	}
	key := sfu.VideoKey{Pub: req.ClientID, Kind: kind}
	if _, ok := s.watching[key]; !ok {
		return nil, perr(CodeInvalidState, "not watching %s of client %d", kind, req.ClientID)
	}
	s.watching[key] = q
	return struct{}{}, nil
}

// handleVideoKeyframe: a viewer's decoder needs a keyframe (notification).
func (h *Hub) handleVideoKeyframe(kind string, s *session, env envelope) (any, error) {
	var req videoTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if _, ok := s.watching[sfu.VideoKey{Pub: req.ClientID, Kind: kind}]; ok && h.d.SFU != nil {
		h.d.SFU.RequestKeyframe(s.id, req.ClientID, kind)
	}
	return nil, nil
}
