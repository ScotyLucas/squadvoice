package sfu

import (
	"io"
	"log/slog"
	"net"
	"os"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

// testClient plays the role of the SquadVoice client: it makes the initial
// offer and answers the server's renegotiation offers (polite peer).
type testClient struct {
	t      *testing.T
	id     int
	sfu    *SFU
	pc     *webrtc.PeerConnection
	msgs   chan [2]any
	tracks chan *webrtc.TrackRemote
	lists  chan []Track
	done   chan struct{}
}

func newTestSFU(t *testing.T) *SFU {
	t.Helper()
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelWarn}))
	s, err := New(Config{BindAddress: "127.0.0.1", Port: 0, Logger: log})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

func newTestClient(t *testing.T, s *SFU, id int, publish bool) (*testClient, *webrtc.TrackLocalStaticSample) {
	t.Helper()
	se := webrtc.SettingEngine{}
	se.SetIncludeLoopbackCandidate(true)
	se.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	se.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	m := &webrtc.MediaEngine{}
	if err := m.RegisterDefaultCodecs(); err != nil {
		t.Fatal(err)
	}
	api := webrtc.NewAPI(webrtc.WithMediaEngine(m), webrtc.WithSettingEngine(se))
	pc, err := api.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	c := &testClient{
		t: t, id: id, sfu: s, pc: pc,
		msgs:   make(chan [2]any, 64),
		tracks: make(chan *webrtc.TrackRemote, 8),
		lists:  make(chan []Track, 64),
		done:   make(chan struct{}),
	}
	t.Cleanup(func() { close(c.done); pc.Close() })

	var mic *webrtc.TrackLocalStaticSample
	if publish {
		mic, err = webrtc.NewTrackLocalStaticSample(webrtc.RTPCodecCapability{MimeType: webrtc.MimeTypeOpus, ClockRate: 48000, Channels: 2}, "mic", "local")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pc.AddTransceiverFromTrack(mic, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionSendrecv}); err != nil {
			t.Fatal(err)
		}
	} else if _, err := pc.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly}); err != nil {
		t.Fatal(err)
	}
	pc.OnTrack(func(tr *webrtc.TrackRemote, _ *webrtc.RTPReceiver) { c.tracks <- tr })

	if err := s.AddPeer(id, func(typ string, d any) {
		select {
		case c.msgs <- [2]any{typ, d}:
		default:
			t.Errorf("client %d: message queue full", id)
		}
	}); err != nil {
		t.Fatal(err)
	}
	go c.loop()

	offer, err := pc.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(pc)
	if err := pc.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	<-gathered
	s.HandleOffer(id, pc.LocalDescription().SDP, 1)
	return c, mic
}

func (c *testClient) loop() {
	for {
		select {
		case <-c.done:
			return
		case m := <-c.msgs:
			d := m[1].(map[string]any)
			switch m[0].(string) {
			case "rtc.answer":
				if err := c.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: d["sdp"].(string)}); err != nil {
					c.t.Errorf("client %d: set answer: %v", c.id, err)
				}
			case "rtc.offer":
				if err := c.pc.SetRemoteDescription(webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: d["sdp"].(string)}); err != nil {
					c.t.Errorf("client %d: set offer: %v", c.id, err)
					continue
				}
				ans, err := c.pc.CreateAnswer(nil)
				if err != nil {
					c.t.Errorf("client %d: create answer: %v", c.id, err)
					continue
				}
				gathered := webrtc.GatheringCompletePromise(c.pc)
				if err := c.pc.SetLocalDescription(ans); err != nil {
					c.t.Errorf("client %d: set local answer: %v", c.id, err)
					continue
				}
				<-gathered
				c.sfu.HandleAnswer(c.id, c.pc.LocalDescription().SDP, d["rev"].(int))
			case "media.tracks":
				c.lists <- d["tracks"].([]Track)
			}
		}
	}
}

// waitTracks waits for a media.tracks event with the given number of tracks.
func (c *testClient) waitTracks(n int) []Track {
	c.t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		select {
		case l := <-c.lists:
			if len(l) == n {
				return l
			}
		case <-deadline:
			c.t.Fatalf("client %d: no media.tracks with %d tracks", c.id, n)
		}
	}
}

// speak sends Opus frames on the track until stop is closed.
func speak(mic *webrtc.TrackLocalStaticSample, stop <-chan struct{}, wg *sync.WaitGroup) {
	defer wg.Done()
	t := time.NewTicker(20 * time.Millisecond)
	defer t.Stop()
	frame := []byte{0xfc, 0xff, 0xfe} // Opus frame (content is irrelevant to the SFU)
	for {
		select {
		case <-stop:
			return
		case <-t.C:
			mic.WriteSample(media.Sample{Data: frame, Duration: 20 * time.Millisecond})
		}
	}
}

// readPackets reads RTP packets into a channel of sequence numbers.
func readPackets(tr *webrtc.TrackRemote) <-chan uint16 {
	ch := make(chan uint16, 1024)
	go func() {
		defer close(ch)
		for {
			pkt, _, err := tr.ReadRTP()
			if err != nil {
				if err != io.EOF {
					return
				}
				return
			}
			select {
			case ch <- pkt.SequenceNumber:
			default:
			}
		}
	}()
	return ch
}

func drain(ch <-chan uint16) (n int, last uint16) {
	for {
		select {
		case s, ok := <-ch:
			if !ok {
				return
			}
			n++
			last = s
		default:
			return
		}
	}
}

func TestForwardingMuteAndUnroute(t *testing.T) {
	s := newTestSFU(t)
	alice, mic := newTestClient(t, s, 1, true)
	bob, _ := newTestClient(t, s, 2, false)
	alice.waitTracks(0)
	bob.waitTracks(0)

	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go speak(mic, stop, &wg)
	defer func() { close(stop); wg.Wait() }()

	s.SetState(State{Audio: map[int][]int{1: {2}, 2: {1}}, Allowed: map[int]bool{1: true, 2: true}})

	l := bob.waitTracks(1)
	if l[0].StreamID != "c1-audio" || l[0].ClientID != 1 || l[0].Kind != "audio" {
		t.Fatalf("unexpected track list %+v", l)
	}
	var tr *webrtc.TrackRemote
	select {
	case tr = <-bob.tracks:
	case <-time.After(10 * time.Second):
		t.Fatal("bob never received alice's track")
	}
	if tr.StreamID() != "c1-audio" {
		t.Fatalf("stream id = %q, want c1-audio", tr.StreamID())
	}
	pkts := readPackets(tr)
	time.Sleep(500 * time.Millisecond)
	n, lastBefore := drain(pkts)
	if n < 10 {
		t.Fatalf("bob received only %d packets in 500ms", n)
	}

	// Muted (or no talk power): nothing is forwarded.
	s.SetState(State{Audio: map[int][]int{1: {2}, 2: {1}}, Allowed: map[int]bool{1: false, 2: true}})
	time.Sleep(200 * time.Millisecond)
	if n, last := drain(pkts); n > 0 {
		lastBefore = last
	}
	time.Sleep(500 * time.Millisecond)
	if n, _ := drain(pkts); n > 0 {
		t.Fatalf("bob received %d packets while alice was muted", n)
	}

	// Unmuted: forwarding resumes with contiguous sequence numbers.
	s.SetState(State{Audio: map[int][]int{1: {2}, 2: {1}}, Allowed: map[int]bool{1: true, 2: true}})
	var first uint16
	select {
	case first = <-pkts:
	case <-time.After(3 * time.Second):
		t.Fatal("no packets after unmute")
	}
	if first != lastBefore+1 {
		t.Fatalf("sequence gap after unmute: %d -> %d", lastBefore, first)
	}

	// Alice's own audio is never sent back to her.
	if f := s.ForwardedTracks(1); len(f) != 0 {
		t.Fatalf("alice receives %v", f)
	}

	// Different channels / deafened: the track is removed.
	s.SetState(State{Audio: map[int][]int{}, Allowed: map[int]bool{1: true, 2: true}})
	bob.waitTracks(0)
	if f := s.ForwardedTracks(2); len(f) != 0 {
		t.Fatalf("bob still receives %v", f)
	}

	// Rejoining reuses the transceiver instead of growing the SDP.
	before := len(bob.pc.GetTransceivers())
	s.SetState(State{Audio: map[int][]int{2: {1}}, Allowed: map[int]bool{1: true, 2: true}})
	bob.waitTracks(1)
	if after := len(bob.pc.GetTransceivers()); after != before {
		t.Fatalf("transceivers grew from %d to %d", before, after)
	}

	// Removing the publisher removes its track everywhere.
	s.RemovePeer(1)
	bob.waitTracks(0)
}

func TestImpoliteServerIgnoresCollidingOffer(t *testing.T) {
	s := newTestSFU(t)
	_, mic := newTestClient(t, s, 1, true)
	stop := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go speak(mic, stop, &wg)
	defer func() { close(stop); wg.Wait() }()

	// A raw subscriber that never answers, so the server's offer stays pending.
	p2, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	defer p2.Close()
	p2.AddTransceiverFromKind(webrtc.RTPCodecTypeAudio, webrtc.RTPTransceiverInit{Direction: webrtc.RTPTransceiverDirectionRecvonly})
	got := make(chan string, 16)
	s.AddPeer(2, func(typ string, d any) { got <- typ })
	offer, _ := p2.CreateOffer(nil)
	p2.SetLocalDescription(offer)
	s.HandleOffer(2, offer.SDP, 1)
	if typ := <-got; typ != "rtc.answer" {
		t.Fatalf("got %s, want rtc.answer", typ)
	}
	s.SetState(State{Audio: map[int][]int{2: {1}}, Allowed: map[int]bool{1: true}})
	deadline := time.After(10 * time.Second)
	for typ := ""; typ != "rtc.offer"; {
		select {
		case typ = <-got:
		case <-deadline:
			t.Fatal("server never offered")
		}
	}
	// The client now offers too (glare): the server must ignore it.
	s.HandleOffer(2, offer.SDP, 2)
	select {
	case typ := <-got:
		if typ == "rtc.answer" {
			t.Fatal("impolite server answered a colliding offer")
		}
	case <-time.After(300 * time.Millisecond):
	}
}
