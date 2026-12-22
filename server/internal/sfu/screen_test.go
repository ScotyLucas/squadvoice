package sfu

import (
	"testing"

	"github.com/pion/rtp"
)

func TestVP8Keyframe(t *testing.T) {
	cases := []struct {
		name string
		p    []byte
		want bool
	}{
		{"plain keyframe", []byte{0x10, 0x00, 0x9d}, true},
		{"plain interframe", []byte{0x10, 0x01, 0x9d}, false},
		{"continuation packet", []byte{0x00, 0x00}, false},
		{"other partition", []byte{0x11, 0x00}, false},
		{"15-bit picture id + tl0 + tid, key", []byte{0x90, 0xe0, 0x81, 0x23, 0x05, 0x40, 0x00}, true},
		{"7-bit picture id, inter", []byte{0x90, 0x80, 0x12, 0x01}, false},
		{"truncated", []byte{0x90, 0x80}, false},
		{"empty", nil, false},
	}
	for _, c := range cases {
		if got := vp8Keyframe(c.p); got != c.want {
			t.Errorf("%s: got %v", c.name, got)
		}
	}
}

type fwdHarness struct {
	t    *testing.T
	src  *screenSource
	f    *forwarder
	out  []rtp.Packet
	plis []uint32
	l    map[string]*layer
}

func newHarness(t *testing.T, rids []string, quality string) *fwdHarness {
	h := &fwdHarness{t: t, l: map[string]*layer{}}
	h.src = newScreenSource(&peer{id: 7}, KindScreen)
	h.src.sendPLI = func(ssrc uint32) { h.plis = append(h.plis, ssrc) }
	for i, rid := range rids {
		l := &layer{rid: rid, ssrc: uint32(i + 1)}
		h.src.layers[rid] = l
		h.l[rid] = l
	}
	f, err := newForwarder(h.src, 1, quality)
	if err != nil {
		t.Fatal(err)
	}
	f.write = func(p *rtp.Packet) error { h.out = append(h.out, *p); return nil }
	h.f = f
	f.attach()
	return h
}

var (
	keyPayload   = []byte{0x10, 0x00, 0x9d}
	interPayload = []byte{0x10, 0x01, 0x9d}
	contPayload  = []byte{0x00, 0xaa}
)

func (h *fwdHarness) push(rid string, seq uint16, ts uint32, payload []byte) {
	h.f.push(h.l[rid], &rtp.Packet{Header: rtp.Header{SequenceNumber: seq, Timestamp: ts, SSRC: h.l[rid].ssrc}, Payload: payload})
}

func (h *fwdHarness) last() rtp.Packet { return h.out[len(h.out)-1] }

func TestForwarderSwitchesOnKeyframes(t *testing.T) {
	h := newHarness(t, []string{"h", "m", "l"}, QualityHigh)
	if len(h.plis) != 1 || h.plis[0] != 1 {
		t.Fatalf("expected a keyframe request for layer h, got %v", h.plis)
	}
	h.push("l", 10, 500, keyPayload)
	h.push("h", 99, 1000, interPayload)
	if len(h.out) != 0 {
		t.Fatalf("forwarded before a keyframe of the wanted layer: %+v", h.out)
	}
	h.push("h", 100, 4000, keyPayload)
	h.push("h", 101, 4000, contPayload)
	h.push("h", 102, 7000, interPayload)
	if len(h.out) != 3 || h.out[0].SequenceNumber != 100 || h.out[2].Timestamp != 7000 {
		t.Fatalf("start: %+v", h.out)
	}
	if h.out[0].Extension || h.out[0].Extensions != nil {
		t.Fatal("header extensions must be stripped")
	}

	// Switch to low: keep forwarding h until l delivers a keyframe.
	h.f.setQuality(QualityLow)
	if h.plis[len(h.plis)-1] != 3 {
		t.Fatalf("no keyframe request for layer l: %v", h.plis)
	}
	h.push("l", 20, 900, interPayload)
	h.push("h", 103, 10000, interPayload)
	if n := len(h.out); n != 4 || h.last().SequenceNumber != 103 {
		t.Fatalf("before switch: %+v", h.out)
	}
	h.push("l", 21, 1200, keyPayload)
	if h.last().SequenceNumber != 104 || h.last().Timestamp != 10000+switchFrameDelta {
		t.Fatalf("switch not continuous: seq %d ts %d", h.last().SequenceNumber, h.last().Timestamp)
	}
	h.push("l", 22, 1200, contPayload)
	h.push("l", 23, 4200, interPayload)
	if h.last().SequenceNumber != 106 || h.last().Timestamp != 10000+switchFrameDelta+3000 {
		t.Fatalf("after switch: seq %d ts %d", h.last().SequenceNumber, h.last().Timestamp)
	}
	n := len(h.out)
	h.push("h", 104, 13000, interPayload) // old layer: dropped
	h.push("l", 19, 600, interPayload)    // reordered, older than the switch: dropped
	if len(h.out) != n {
		t.Fatalf("forwarded a packet that must be dropped: %+v", h.out[n:])
	}
	// A reordered packet after the switch keeps its relative position.
	h.push("l", 25, 7200, interPayload)
	h.push("l", 24, 4200, contPayload)
	if h.out[len(h.out)-1].SequenceNumber != 107 || h.out[len(h.out)-2].SequenceNumber != 108 {
		t.Fatalf("reordering not preserved: %+v", h.out[len(h.out)-2:])
	}
}

func TestForwarderAutoQualityAndFallback(t *testing.T) {
	h := newHarness(t, []string{"h", "m", "l"}, QualityAuto)
	h.push("h", 1, 0, keyPayload)
	if h.f.currentRID() != "h" {
		t.Fatalf("auto should start at h, got %s", h.f.currentRID())
	}
	for range lossLimit {
		h.f.onLoss(0.2)
	}
	h.push("m", 50, 0, keyPayload)
	if h.f.currentRID() != "m" {
		t.Fatalf("heavy loss should step down to m, got %s", h.f.currentRID())
	}
	for range cleanLimit {
		h.f.onLoss(0)
	}
	h.push("h", 2, 3000, keyPayload)
	if h.f.currentRID() != "h" {
		t.Fatalf("clean reports should step back up to h, got %s", h.f.currentRID())
	}

	// Without simulcast every quality maps to the single layer.
	s := newHarness(t, []string{""}, QualityLow)
	s.push("", 1, 0, keyPayload)
	if s.f.currentRID() != "" || len(s.out) != 1 {
		t.Fatalf("single layer not forwarded: %q %d", s.f.currentRID(), len(s.out))
	}

	// A missing layer falls back to the nearest one.
	m := newHarness(t, []string{"h", "l"}, QualityMedium)
	m.push("l", 1, 0, keyPayload)
	if m.f.currentRID() != "l" {
		t.Fatalf("medium without m should use l, got %s", m.f.currentRID())
	}
}
