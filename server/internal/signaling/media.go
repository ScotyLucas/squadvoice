package signaling

import (
	"github.com/pion/webrtc/v4"

	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/sfu"
)

// Media is the SFU as seen by the hub (implemented by *sfu.SFU).
type Media interface {
	Port() int
	AddPeer(clientID int, send func(t string, d any)) error
	RemovePeer(clientID int)
	// SetState replaces the desired media routing.
	SetState(st sfu.State)
	// RequestKeyframe asks the sharer for a keyframe for one viewer.
	RequestKeyframe(subscriber, publisher int)
	HandleOffer(clientID int, sdp string, rev int)
	HandleAnswer(clientID int, sdp string, rev int)
	HandleCandidate(clientID int, c webrtc.ICECandidateInit)
}

func (h *Hub) mediaPort() int {
	if h.d.SFU == nil {
		return 0
	}
	return h.d.SFU.Port()
}

// canTalkLocked reports whether s has enough talk power in its channel.
func (h *Hub) canTalkLocked(s *session) bool {
	ch, ok := h.d.Tree.Get(h.d.Presence.ChannelOf(s.id))
	if !ok {
		return false
	}
	return permissions.CanTalk(h.d.Perms.TalkPower(s.serverGroup, s.channelGroup), ch.NeededTalkPower)
}

// syncMediaLocked pushes the desired media routing to the SFU (§7.1, §7.5):
// everyone receives the audio of the others in the same channel, unless
// deafened; audio is forwarded only from clients that are not muted or
// deafened and have enough talk power. The SFU only renegotiates on change.
func (h *Hub) syncMediaLocked() {
	if h.d.SFU == nil {
		return
	}
	st := sfu.State{
		Audio:   make(map[int][]int, len(h.sessions)),
		Allowed: make(map[int]bool, len(h.sessions)),
		Screen:  map[int]map[int]string{},
	}
	for id, s := range h.sessions {
		st.Allowed[id] = !s.muted && !s.deafened && h.canTalkLocked(s)
		ch := h.d.Presence.ChannelOf(id)
		for pub, q := range s.screenSubs {
			if o := h.sessions[pub]; o != nil && o.screen != nil && h.d.Presence.ChannelOf(pub) == ch {
				if st.Screen[id] == nil {
					st.Screen[id] = map[int]string{}
				}
				st.Screen[id][pub] = q
			}
		}
		if s.deafened {
			continue
		}
		for _, o := range h.d.Presence.Members(ch) {
			if o != id {
				st.Audio[id] = append(st.Audio[id], o)
			}
		}
	}
	h.d.SFU.SetState(st)
}

// handleVoiceSpeaking handles the voice.speaking notification (§5.3).
func (h *Hub) handleVoiceSpeaking(s *session, env envelope) (any, error) {
	var req voiceSpeakingReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if req.Speaking && (s.muted || s.deafened || !h.canTalkLocked(s)) {
		return nil, nil
	}
	if req.Speaking == s.speaking {
		return nil, nil
	}
	s.speaking = req.Speaking
	h.broadcastLocked(outMsg{T: "client.speaking", D: map[string]any{"client_id": s.id, "speaking": s.speaking}}, nil)
	return nil, nil
}

// handleRTC handles rtc.offer / rtc.answer / rtc.candidate (§7.2). Called
// without the hub lock.
func (h *Hub) handleRTC(s *session, env envelope) {
	if h.d.SFU == nil {
		return
	}
	switch env.T {
	case "rtc.offer", "rtc.answer":
		var req rtcSDP
		if decode(env, &req) != nil || req.SDP == "" {
			return
		}
		if env.T == "rtc.offer" {
			h.d.SFU.HandleOffer(s.id, req.SDP, req.Rev)
		} else {
			h.d.SFU.HandleAnswer(s.id, req.SDP, req.Rev)
		}
	case "rtc.candidate":
		var req rtcCandidate
		if decode(env, &req) != nil || req.Candidate == nil {
			return // end-of-candidates: nothing to do for an ICE-lite server
		}
		h.d.SFU.HandleCandidate(s.id, webrtc.ICECandidateInit{
			Candidate: *req.Candidate, SDPMid: req.SDPMid, SDPMLineIndex: req.SDPMLineIndex,
		})
	}
}
