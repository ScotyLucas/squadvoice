package sfu

import (
	"errors"
	"maps"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/webrtc/v4"
)

// ---- peers ----

type peer struct {
	id   int
	sfu  *SFU
	pc   *webrtc.PeerConnection
	send Sender

	// allowed gates forwarding of this client's audio (muted / talk power).
	allowed atomic.Bool

	// guarded by SFU.mu
	audio *webrtc.TrackLocalStaticRTP // published microphone, nil until RTP arrives
	video map[string]*screenSource    // published videos by kind, created when RTP arrives
	// videoKinds maps the client's msid stream id to a video kind
	// (announced in screen.start / camera.start). Unknown = screen.
	videoKinds map[string]string

	// guarded by neg
	neg            sync.Mutex
	closed         bool
	ready          bool // the client's initial offer has been answered
	rev            int  // revision of our last offer
	awaitingAnswer bool
	needOffer      bool
	forwarded      map[trackKey]*forwardedTrack
}

// trackKey identifies a forwarded track on a subscriber's connection.
type trackKey struct {
	pub  int
	kind string // "audio" | "screen" | "camera"
}

type forwardedTrack struct {
	sender *webrtc.RTPSender
	audio  *webrtc.TrackLocalStaticRTP // audio: the shared publisher track
	screen *forwarder                  // screen: this subscriber's own forwarder
}

// AddPeer creates the PeerConnection for a newly authenticated client.
func (s *SFU) AddPeer(id int, send func(t string, d any)) error {
	s.apiMu.RLock()
	api := s.api
	s.apiMu.RUnlock()
	pc, err := api.NewPeerConnection(webrtc.Configuration{
		BundlePolicy:  webrtc.BundlePolicyMaxBundle,
		RTCPMuxPolicy: webrtc.RTCPMuxPolicyRequire,
	})
	if err != nil {
		return err
	}
	p := &peer{id: id, sfu: s, pc: pc, send: send, forwarded: map[trackKey]*forwardedTrack{},
		video: map[string]*screenSource{}, videoKinds: map[string]string{}}
	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { s.onTrack(p, remote) })
	pc.OnConnectionStateChange(func(st webrtc.PeerConnectionState) {
		s.log.Debug("media connection state", "client_id", id, "state", st.String())
		if st == webrtc.PeerConnectionStateFailed {
			s.log.Warn("media connection failed (is UDP port reachable?)", "client_id", id, "udp_port", s.port)
		}
	})

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		pc.Close()
		return errors.New("sfu closed")
	}
	if old := s.peers[id]; old != nil {
		go old.close()
	}
	s.peers[id] = p
	return nil
}

// RemovePeer closes a client's PeerConnection and stops forwarding its media.
func (s *SFU) RemovePeer(id int) {
	s.mu.Lock()
	p := s.peers[id]
	delete(s.peers, id)
	s.mu.Unlock()
	if p == nil {
		return
	}
	go p.close()
	s.kickWorker()
}

func (p *peer) close() {
	p.neg.Lock()
	p.closed = true
	for _, f := range p.forwarded {
		if f.screen != nil {
			f.screen.detach()
		}
	}
	p.neg.Unlock()
	p.pc.Close()
}

// SetState replaces the desired routing. Cheap to call often; only real
// routing changes trigger work, quality changes don't renegotiate.
func (s *SFU) SetState(st State) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, p := range s.peers {
		p.allowed.Store(st.Allowed[id])
	}
	norm := st.normalized()
	if norm.equalRoutes(s.desired) {
		return
	}
	s.desired = norm
	s.kickWorker()
}

func (s *SFU) peer(id int) *peer {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.peers[id]
}

func (s *SFU) kickWorker() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

// SetVideoKind records which kind of video a client sends in the media
// stream with the given msid stream id (from screen.start / camera.start).
func (s *SFU) SetVideoKind(clientID int, streamID, kind string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p := s.peers[clientID]; p != nil && streamID != "" && ValidVideoKind(kind) {
		p.videoKinds[streamID] = kind
		s.log.Debug("video stream announced", "client_id", clientID, "stream_id", streamID, "kind", kind)
	}
}

// RequestKeyframe asks the publisher for a keyframe of the video layer the
// subscriber watches (screen.keyframe / camera.keyframe; throttled).
func (s *SFU) RequestKeyframe(subscriber, publisher int, kind string) {
	p := s.peer(subscriber)
	if p == nil {
		return
	}
	p.neg.Lock()
	f := p.forwarded[trackKey{publisher, kind}]
	p.neg.Unlock()
	if f != nil {
		f.screen.requestKeyframe()
	}
}

// ---- media forwarding ----

func (s *SFU) onTrack(p *peer, remote *webrtc.TrackRemote) {
	if remote.Kind() == webrtc.RTPCodecTypeVideo {
		s.onScreenTrack(p, remote)
		return
	}
	local, err := webrtc.NewTrackLocalStaticRTP(remote.Codec().RTPCodecCapability, "audio", StreamID(p.id, "audio"))
	if err != nil {
		s.log.Error("create forward track", "client_id", p.id, "err", err)
		return
	}
	s.mu.Lock()
	p.audio = local
	s.mu.Unlock()
	s.kickWorker()
	s.log.Debug("receiving audio", "client_id", p.id, "codec", remote.Codec().MimeType)

	// Dropped packets (muted / no talk power) are taken out of the sequence
	// so receivers don't see them as loss and ask for retransmissions.
	var dropped uint16
	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			return
		}
		if !p.allowed.Load() {
			dropped++
			continue
		}
		pkt.SequenceNumber -= dropped
		// Header extension ids were negotiated with the publisher, not
		// with the subscribers; drop them (interceptors add their own).
		pkt.Extension = false
		pkt.Extensions = nil
		if err := local.WriteRTP(pkt); err != nil && !errors.Is(err, net.ErrClosed) {
			s.log.Debug("forward rtp", "client_id", p.id, "err", err)
		}
	}
}

func (s *SFU) onScreenTrack(p *peer, remote *webrtc.TrackRemote) {
	s.mu.Lock()
	kind := p.videoKinds[remote.StreamID()]
	if kind == "" {
		kind = KindScreen // clients before 0.2 only send screens
	}
	src := p.video[kind]
	if src == nil {
		src = newScreenSource(p, kind)
		p.video[kind] = src
	}
	s.mu.Unlock()
	s.log.Debug("receiving video layer", "client_id", p.id, "kind", kind, "rid", remote.RID(), "codec", remote.Codec().MimeType,
		"stream_id", remote.StreamID(), "track_id", remote.ID())
	l := src.addLayer(remote)
	s.kickWorker()
	src.readLayer(l, remote)
}

// worker applies the desired routing to the PeerConnections.
func (s *SFU) worker() {
	defer s.workers.Done()
	for {
		select {
		case <-s.done:
			return
		case <-s.kick:
			s.reconcile()
		}
	}
}

type wantedTrack struct {
	audio   *webrtc.TrackLocalStaticRTP
	screen  *screenSource
	quality string
}

func (s *SFU) reconcile() {
	s.mu.Lock()
	var changed []*peer
	for subID, sub := range s.peers {
		want := map[trackKey]wantedTrack{}
		for _, pubID := range s.desired.Audio[subID] {
			if pub := s.peers[pubID]; pub != nil && pub.audio != nil && pubID != subID {
				want[trackKey{pubID, "audio"}] = wantedTrack{audio: pub.audio}
			}
		}
		for vk, q := range s.desired.Video[subID] {
			if pub := s.peers[vk.Pub]; pub != nil && pub.video[vk.Kind] != nil && vk.Pub != subID {
				want[trackKey{vk.Pub, vk.Kind}] = wantedTrack{screen: pub.video[vk.Kind], quality: q}
			}
		}
		sub.neg.Lock()
		if sub.closed || !sub.ready {
			sub.neg.Unlock()
			continue
		}
		if sub.applyLocked(want) {
			sub.needOffer = true
			changed = append(changed, sub)
		}
		sub.neg.Unlock()
	}
	s.mu.Unlock()

	for _, p := range changed {
		p.neg.Lock()
		p.maybeOfferLocked()
		p.neg.Unlock()
	}
}

// applyLocked adds/removes forwarded tracks to match want and updates screen
// qualities. Reports whether the track set changed (renegotiation needed).
func (sub *peer) applyLocked(want map[trackKey]wantedTrack) bool {
	log := sub.sfu.log
	dirty := false
	for k, f := range sub.forwarded {
		w, ok := want[k]
		if ok && ((f.audio != nil && f.audio == w.audio) || (f.screen != nil && f.screen.src == w.screen)) {
			if f.screen != nil {
				f.screen.setQuality(w.quality)
			}
			continue
		}
		if err := sub.pc.RemoveTrack(f.sender); err != nil {
			log.Debug("remove track", "client_id", sub.id, "publisher", k.pub, "kind", k.kind, "err", err)
		}
		if f.screen != nil {
			f.screen.detach()
		}
		delete(sub.forwarded, k)
		dirty = true
	}
	for k, w := range want {
		if _, ok := sub.forwarded[k]; ok {
			continue
		}
		ft := &forwardedTrack{audio: w.audio}
		var local webrtc.TrackLocal = w.audio
		if w.screen != nil {
			fw, err := newForwarder(w.screen, sub.id, w.quality)
			if err != nil {
				log.Error("create screen forwarder", "client_id", sub.id, "err", err)
				continue
			}
			ft.screen, local = fw, fw.track
		}
		snd, err := sub.pc.AddTrack(local)
		if err != nil {
			log.Warn("add forwarded track", "client_id", sub.id, "publisher", k.pub, "kind", k.kind, "err", err)
			continue
		}
		ft.sender = snd
		if ft.screen != nil {
			ft.screen.attach()
			go ft.screen.readRTCP(snd)
		} else {
			go drainRTCP(snd)
		}
		sub.forwarded[k] = ft
		dirty = true
	}
	return dirty
}

// drainRTCP reads RTCP for a sender; required for the interceptors (NACK,
// reports) to work. Returns when the sender is stopped.
func drainRTCP(snd *webrtc.RTPSender) {
	buf := make([]byte, 1500)
	for {
		if _, _, err := snd.Read(buf); err != nil {
			return
		}
	}
}

// StreamID is the msid stream id for a client's track (docs/protocol.md §7.3).
func StreamID(clientID int, kind string) string {
	return "c" + strconv.Itoa(clientID) + "-" + kind
}

// ---- negotiation (perfect negotiation; the server is impolite) ----

// waitGathering waits until all local candidates are in the description
// (instant with the UDP mux; bounded for safety).
func (p *peer) waitGathering(done <-chan struct{}) {
	select {
	case <-done:
	case <-time.After(gatherTimeout):
		p.sfu.log.Warn("ICE gathering timed out", "client_id", p.id)
	}
}

func (p *peer) maybeOfferLocked() {
	if p.closed || !p.ready || !p.needOffer || p.awaitingAnswer || p.pc.SignalingState() != webrtc.SignalingStateStable {
		return
	}
	p.needOffer = false
	offer, err := p.pc.CreateOffer(nil)
	if err != nil {
		p.sfu.log.Error("create offer", "client_id", p.id, "err", err)
		return
	}
	gathered := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(offer); err != nil {
		p.sfu.log.Error("set local offer", "client_id", p.id, "err", err)
		return
	}
	p.waitGathering(gathered)
	p.rev++
	p.awaitingAnswer = true
	p.send("rtc.offer", map[string]any{"sdp": p.pc.LocalDescription().SDP, "rev": p.rev})
}

func (p *peer) sendTracksLocked() {
	keys := slices.SortedFunc(maps.Keys(p.forwarded), func(a, b trackKey) int {
		if a.pub != b.pub {
			return a.pub - b.pub
		}
		return strings.Compare(a.kind, b.kind)
	})
	tracks := make([]Track, 0, len(keys))
	for _, k := range keys {
		tracks = append(tracks, Track{StreamID: StreamID(k.pub, k.kind), ClientID: k.pub, Kind: k.kind})
	}
	p.send("media.tracks", map[string]any{"tracks": tracks})
}

// HandleOffer processes an rtc.offer from the client.
func (s *SFU) HandleOffer(id int, sdp string, rev int) {
	p := s.peer(id)
	if p == nil {
		return
	}
	p.neg.Lock()
	defer p.neg.Unlock()
	if p.closed {
		return
	}
	if p.awaitingAnswer || p.pc.SignalingState() != webrtc.SignalingStateStable {
		// Glare: we are impolite and keep our offer; the client rolls back.
		s.log.Debug("ignoring colliding offer", "client_id", id, "rev", rev)
		return
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: sdp}); err != nil {
		s.log.Warn("invalid offer from client", "client_id", id, "err", err)
		return
	}
	answer, err := p.pc.CreateAnswer(nil)
	if err != nil {
		s.log.Error("create answer", "client_id", id, "err", err)
		return
	}
	gathered := webrtc.GatheringCompletePromise(p.pc)
	if err := p.pc.SetLocalDescription(answer); err != nil {
		s.log.Error("set local answer", "client_id", id, "err", err)
		return
	}
	p.waitGathering(gathered)
	p.send("rtc.answer", map[string]any{"sdp": p.pc.LocalDescription().SDP, "rev": rev})
	firstTime := !p.ready
	p.ready = true
	p.sendTracksLocked()
	p.maybeOfferLocked()
	if firstTime {
		s.kickWorker()
	}
}

// HandleAnswer processes an rtc.answer to our latest offer.
func (s *SFU) HandleAnswer(id int, sdp string, rev int) {
	p := s.peer(id)
	if p == nil {
		return
	}
	p.neg.Lock()
	defer p.neg.Unlock()
	if p.closed || !p.awaitingAnswer || rev != p.rev {
		s.log.Debug("dropping stale answer", "client_id", id, "rev", rev, "want", p.rev)
		return
	}
	if err := p.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}); err != nil {
		s.log.Warn("invalid answer from client", "client_id", id, "err", err)
		p.awaitingAnswer = false
		p.needOffer = true
		return
	}
	p.awaitingAnswer = false
	p.sendTracksLocked()
	p.maybeOfferLocked()
}

// HandleCandidate adds a trickled remote ICE candidate.
func (s *SFU) HandleCandidate(id int, c webrtc.ICECandidateInit) {
	p := s.peer(id)
	if p == nil || c.Candidate == "" {
		return
	}
	p.neg.Lock()
	defer p.neg.Unlock()
	if p.closed || p.pc.RemoteDescription() == nil {
		return
	}
	if err := p.pc.AddICECandidate(c); err != nil {
		s.log.Debug("add ice candidate", "client_id", id, "err", err)
	}
}

// ForwardedTracks returns "audio:<id>" / "screen:<id>" / "camera:<id>" entries currently
// forwarded to a client (tests and diagnostics).
func (s *SFU) ForwardedTracks(id int) []string {
	p := s.peer(id)
	if p == nil {
		return nil
	}
	p.neg.Lock()
	defer p.neg.Unlock()
	out := make([]string, 0, len(p.forwarded))
	for k := range p.forwarded {
		out = append(out, k.kind+":"+strconv.Itoa(k.pub))
	}
	slices.Sort(out)
	return out
}
