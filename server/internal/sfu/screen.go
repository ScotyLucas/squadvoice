package sfu

import (
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"
)

// Screen sharing (docs/protocol.md §8).
//
// A sharer publishes one VP8 video track, as simulcast with rids "h" (full),
// "m" (½) and "l" (¼), or as a single layer (rid ""). Every viewer gets its
// own forwarder, which forwards exactly one layer. A layer switch happens only
// on a keyframe of the new layer; sequence numbers and timestamps are
// rewritten so the viewer sees one continuous stream.

const (
	pliMinInterval   = 500 * time.Millisecond // per layer, towards the sharer
	keyframeRetry    = time.Second            // while waiting to switch layers
	switchFrameDelta = 3000                   // 90 kHz ticks between the last old and the first new frame (~33 ms)

	// "auto" quality: step down after lossLimit consecutive lossy receiver
	// reports, step back up after cleanLimit consecutive clean ones.
	lossyFraction = 0.08
	cleanFraction = 0.02
	lossLimit     = 3
	cleanLimit    = 15
)

// Qualities a viewer can request.
const (
	QualityAuto   = "auto"
	QualityHigh   = "high"
	QualityMedium = "medium"
	QualityLow    = "low"
)

// ValidQuality reports whether q is a protocol quality value.
func ValidQuality(q string) bool {
	switch q {
	case QualityAuto, QualityHigh, QualityMedium, QualityLow:
		return true
	}
	return false
}

// layer is one received simulcast layer.
type layer struct {
	rid     string
	ssrc    uint32
	lastPLI atomic.Int64 // unix nanos
}

// screenSource is the screen published by one client.
type screenSource struct {
	p       *peer
	kind    string            // KindScreen | KindCamera
	sendPLI func(ssrc uint32) // replaceable in tests
	mu      sync.RWMutex
	layers  map[string]*layer
	fwds    map[*forwarder]struct{}
}

func newScreenSource(p *peer, kind string) *screenSource {
	src := &screenSource{p: p, kind: kind, layers: map[string]*layer{}, fwds: map[*forwarder]struct{}{}}
	src.sendPLI = func(ssrc uint32) {
		p.pc.WriteRTCP([]rtcp.Packet{&rtcp.PictureLossIndication{MediaSSRC: ssrc}})
	}
	return src
}

func (src *screenSource) addLayer(remote *webrtc.TrackRemote) *layer {
	l := &layer{rid: remote.RID(), ssrc: uint32(remote.SSRC())}
	src.mu.Lock()
	defer src.mu.Unlock()
	src.layers[l.rid] = l
	src.notifyLocked()
	return l
}

func (src *screenSource) removeLayer(l *layer) {
	src.mu.Lock()
	defer src.mu.Unlock()
	if src.layers[l.rid] == l {
		delete(src.layers, l.rid)
		src.notifyLocked()
	}
}

func (src *screenSource) snapshotLocked() map[string]*layer {
	m := make(map[string]*layer, len(src.layers))
	for k, v := range src.layers {
		m[k] = v
	}
	return m
}

func (src *screenSource) notifyLocked() {
	snap := src.snapshotLocked()
	for f := range src.fwds {
		f.setLayers(snap)
	}
}

// readLayer forwards the packets of one layer until the track ends.
func (src *screenSource) readLayer(l *layer, remote *webrtc.TrackRemote) {
	defer src.removeLayer(l)
	for {
		pkt, _, err := remote.ReadRTP()
		if err != nil {
			return
		}
		if len(pkt.Payload) == 0 {
			continue // padding-only (bandwidth probing)
		}
		src.mu.RLock()
		for f := range src.fwds {
			f.push(l, pkt)
		}
		src.mu.RUnlock()
	}
}

// pli asks the sharer for a keyframe on layer l (throttled).
func (src *screenSource) pli(l *layer) {
	if l == nil {
		return
	}
	now := time.Now().UnixNano()
	last := l.lastPLI.Load()
	if now-last < int64(pliMinInterval) || !l.lastPLI.CompareAndSwap(last, now) {
		return
	}
	src.sendPLI(l.ssrc)
}

// forwarder sends one layer of a screen share to one viewer.
type forwarder struct {
	src   *screenSource
	sub   int
	track *webrtc.TrackLocalStaticRTP
	write func(*rtp.Packet) error // track.WriteRTP; replaceable in tests

	mu        sync.Mutex
	quality   string
	autoLevel int // 0 high, 1 medium, 2 low (quality "auto")
	layers    map[string]*layer
	current   *layer
	target    *layer
	started   bool
	seqOff    uint16
	tsOff     uint32
	lastSeq   uint16
	lastTS    uint32
	switchSeq uint16 // original sequence number of the keyframe we switched on
	lastReq   time.Time
	lossy     int
	clean     int
	switches  int
}

func newForwarder(src *screenSource, sub int, quality string) (*forwarder, error) {
	track, err := webrtc.NewTrackLocalStaticRTP(
		webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeVP8, ClockRate: 90000},
		src.kind, StreamID(src.p.id, src.kind))
	if err != nil {
		return nil, err
	}
	if !ValidQuality(quality) {
		quality = QualityAuto
	}
	return &forwarder{src: src, sub: sub, track: track, write: track.WriteRTP, quality: quality, layers: map[string]*layer{}}, nil
}

// attach starts receiving packets from the source.
func (f *forwarder) attach() {
	f.src.mu.Lock()
	defer f.src.mu.Unlock()
	f.src.fwds[f] = struct{}{}
	f.setLayers(f.src.snapshotLocked())
}

// detach stops receiving packets.
func (f *forwarder) detach() {
	f.src.mu.Lock()
	defer f.src.mu.Unlock()
	delete(f.src.fwds, f)
}

func (f *forwarder) setLayers(ls map[string]*layer) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.layers = ls
	if f.current != nil && ls[f.current.rid] != f.current {
		f.current = nil // layer went away; wait for a keyframe of another one
	}
	f.retargetLocked()
}

func (f *forwarder) setQuality(q string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !ValidQuality(q) || q == f.quality {
		return
	}
	f.quality = q
	f.autoLevel, f.lossy, f.clean = 0, 0, 0
	f.retargetLocked()
}

// preference lists layer rids by level; "" is the single non-simulcast layer.
var preference = [3][]string{
	{"h", "m", "l", ""},
	{"m", "l", "h", ""},
	{"l", "m", "h", ""},
}

func (f *forwarder) pickLocked() *layer {
	level := f.autoLevel
	switch f.quality {
	case QualityHigh:
		level = 0
	case QualityMedium:
		level = 1
	case QualityLow:
		level = 2
	}
	for _, rid := range preference[level] {
		if l := f.layers[rid]; l != nil {
			return l
		}
	}
	return nil
}

func (f *forwarder) retargetLocked() {
	want := f.pickLocked()
	if want == nil || want == f.current {
		f.target = nil
		return
	}
	if want != f.target {
		f.target = want
		f.requestLocked()
	}
}

func (f *forwarder) requestLocked() {
	l := f.target
	if l == nil {
		l = f.current
	}
	f.lastReq = time.Now()
	f.src.pli(l)
}

// requestKeyframe handles a keyframe request from the viewer.
func (f *forwarder) requestKeyframe() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.requestLocked()
}

// push receives a packet of layer l (called by the layer's reader).
func (f *forwarder) push(l *layer, pkt *rtp.Packet) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if l == f.target && vp8Keyframe(pkt.Payload) {
		if f.started {
			f.seqOff = f.lastSeq + 1 - pkt.SequenceNumber
			f.tsOff = f.lastTS + switchFrameDelta - pkt.Timestamp
		} else {
			f.started = true
			f.seqOff, f.tsOff = 0, 0
			f.lastSeq, f.lastTS = pkt.SequenceNumber-1, pkt.Timestamp
		}
		f.current, f.target = l, nil
		f.switchSeq = pkt.SequenceNumber
		f.switches++
	}
	if l == f.current && int16(pkt.SequenceNumber-f.switchSeq) < 0 {
		return // reordered packet from before the switch: would collide with the old layer's numbers
	}
	if l != f.current {
		if f.target != nil && time.Since(f.lastReq) > keyframeRetry {
			f.requestLocked()
		}
		return
	}
	out := *pkt
	out.SequenceNumber += f.seqOff
	out.Timestamp += f.tsOff
	out.Extension = false
	out.Extensions = nil
	if int16(out.SequenceNumber-f.lastSeq) > 0 {
		f.lastSeq, f.lastTS = out.SequenceNumber, out.Timestamp
	}
	f.write(&out)
}

// readRTCP handles the viewer's feedback: keyframe requests and loss reports.
func (f *forwarder) readRTCP(snd *webrtc.RTPSender) {
	for {
		pkts, _, err := snd.ReadRTCP()
		if err != nil {
			return
		}
		for _, p := range pkts {
			switch t := p.(type) {
			case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
				f.requestKeyframe()
			case *rtcp.ReceiverReport:
				for _, r := range t.Reports {
					f.onLoss(float64(r.FractionLost) / 256)
				}
			}
		}
	}
}

func (f *forwarder) onLoss(frac float64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.quality != QualityAuto {
		return
	}
	switch {
	case frac > lossyFraction:
		f.lossy, f.clean = f.lossy+1, 0
	case frac < cleanFraction:
		f.clean, f.lossy = f.clean+1, 0
	}
	if f.lossy >= lossLimit && f.autoLevel < 2 {
		f.autoLevel, f.lossy = f.autoLevel+1, 0
		f.retargetLocked()
	} else if f.clean >= cleanLimit && f.autoLevel > 0 {
		f.autoLevel, f.clean = f.autoLevel-1, 0
		f.retargetLocked()
	}
}

// currentRID returns the forwarded layer ("-" if none yet); for tests.
func (f *forwarder) currentRID() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.current == nil {
		return "-"
	}
	return f.current.rid
}

// vp8Keyframe reports whether an RTP payload starts a VP8 keyframe
// (RFC 7741: start of partition 0 and the P bit of the frame header clear).
func vp8Keyframe(p []byte) bool {
	if len(p) < 1 {
		return false
	}
	b := p[0]
	if b&0x10 == 0 || b&0x07 != 0 { // S bit, partition id
		return false
	}
	i := 1
	if b&0x80 != 0 { // X: extension byte follows
		if len(p) < 2 {
			return false
		}
		ext := p[1]
		i = 2
		if ext&0x80 != 0 { // I: picture id (7 or 15 bits)
			if len(p) <= i {
				return false
			}
			if p[i]&0x80 != 0 {
				i += 2
			} else {
				i++
			}
		}
		if ext&0x40 != 0 { // L: TL0PICIDX
			i++
		}
		if ext&0x30 != 0 { // T or K: TID/KEYIDX byte
			i++
		}
	}
	return len(p) > i && p[i]&0x01 == 0
}
