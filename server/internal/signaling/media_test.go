package signaling

import (
	"encoding/json"
	"maps"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/sfu"
)

// fakeMedia records what the hub asks of the SFU.
type fakeMedia struct {
	mu            sync.Mutex
	peers         map[int]func(string, any)
	routes        map[int][]int
	allowed       map[int]bool
	offers        []int
	video         map[int]map[sfu.VideoKey]string
	keyframes     [][2]int
	keyframeKinds []string
	kinds         map[string]string
}

func newFakeMedia() *fakeMedia { return &fakeMedia{peers: map[int]func(string, any){}} }

func (f *fakeMedia) Port() int { return 9988 }
func (f *fakeMedia) AddPeer(id int, send func(string, any)) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.peers[id] = send
	return nil
}
func (f *fakeMedia) RemovePeer(id int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.peers, id)
}
func (f *fakeMedia) RequestKeyframe(sub, pub int, kind string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.keyframes = append(f.keyframes, [2]int{sub, pub})
	f.keyframeKinds = append(f.keyframeKinds, kind)
}
func (f *fakeMedia) SetVideoKind(id int, streamID, kind string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.kinds == nil {
		f.kinds = map[string]string{}
	}
	f.kinds[streamID] = kind
}
func (f *fakeMedia) SetState(st sfu.State) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.routes, f.allowed, f.video = map[int][]int{}, maps.Clone(st.Allowed), map[int]map[sfu.VideoKey]string{}
	for k, v := range st.Video {
		f.video[k] = maps.Clone(v)
	}
	for k, v := range st.Audio {
		v = slices.Clone(v)
		slices.Sort(v)
		f.routes[k] = v
	}
}
func (f *fakeMedia) HandleOffer(id int, sdp string, rev int) {
	f.mu.Lock()
	f.offers = append(f.offers, id)
	send := f.peers[id]
	f.mu.Unlock()
	send("rtc.answer", map[string]any{"sdp": "answer-for-" + sdp, "rev": rev})
}
func (f *fakeMedia) HandleAnswer(int, string, int)                {}
func (f *fakeMedia) HandleCandidate(int, webrtc.ICECandidateInit) {}

func (f *fakeMedia) state() (map[int][]int, map[int]bool, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return maps.Clone(f.routes), maps.Clone(f.allowed), len(f.peers)
}

// waitState polls until cond holds (the hub syncs after each message).
func (f *fakeMedia) waitState(t *testing.T, what string, cond func(map[int][]int, map[int]bool, int) bool) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		r, a, n := f.state()
		if cond(r, a, n) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: routes=%v allowed=%v peers=%d", what, r, a, n)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func newMediaTestServer(t *testing.T) (*testServer, *fakeMedia) {
	ts := newTestServer(t, nil)
	fm := newFakeMedia()
	ts.hub.d.SFU = fm
	return ts, fm
}

func (c *testClient) notify(t string, d any) {
	c.t.Helper()
	if err := c.conn.WriteJSON(map[string]any{"t": t, "d": d}); err != nil {
		c.t.Fatal(err)
	}
}

func TestMediaRouting(t *testing.T) {
	ts, fm := newMediaTestServer(t)
	a, wa := ts.login("Alice")
	b, wb := ts.login("Bob")
	A, B := wa.ClientID, wb.ClientID
	if wa.ICE.MediaPort != 9988 {
		t.Fatalf("welcome media_port = %d", wa.ICE.MediaPort)
	}
	fm.waitState(t, "same channel", func(r map[int][]int, al map[int]bool, n int) bool {
		return n == 2 && slices.Equal(r[A], []int{B}) && slices.Equal(r[B], []int{A}) && al[A] && al[B]
	})

	// rtc.* goes to the SFU, its reply straight back to the client.
	a.notify("rtc.offer", map[string]any{"sdp": "x", "rev": 7})
	var ans rtcSDP
	json.Unmarshal(a.expect("rtc.answer").D, &ans)
	if ans.SDP != "answer-for-x" || ans.Rev != 7 {
		t.Fatalf("answer %+v", ans)
	}

	// Muting stops forwarding of that client's audio, routes stay.
	b.send("client.update", map[string]any{"muted": true})
	fm.waitState(t, "muted", func(r map[int][]int, al map[int]bool, _ int) bool {
		return !al[B] && al[A] && slices.Equal(r[A], []int{B})
	})
	b.send("client.update", map[string]any{"muted": false})
	fm.waitState(t, "unmuted", func(_ map[int][]int, al map[int]bool, _ int) bool { return al[B] })

	// Deafened clients receive nothing and send nothing.
	a.send("client.update", map[string]any{"deafened": true})
	fm.waitState(t, "deafened", func(r map[int][]int, al map[int]bool, _ int) bool {
		return len(r[A]) == 0 && !al[A] && slices.Equal(r[B], []int{A})
	})
	a.send("client.update", map[string]any{"deafened": false})

	// Different channels: no routes between them.
	b.send("channel.join", map[string]any{"channel_id": wa.Channels[1].ID})
	fm.waitState(t, "split", func(r map[int][]int, _ map[int]bool, _ int) bool {
		return len(r[A]) == 0 && len(r[B]) == 0
	})

	// Not enough talk power: audio is not forwarded.
	gaming := wa.Channels[1]
	tp := 50
	if _, _, err := ts.tree.Update(gaming.ID, channels.Props{NeededTalkPower: &tp}); err != nil {
		t.Fatal(err)
	}
	b.send("client.update", map[string]any{"away": true}) // any message triggers a resync
	fm.waitState(t, "talk power", func(_ map[int][]int, al map[int]bool, _ int) bool { return !al[B] && al[A] })

	// Disconnect removes the peer.
	b.conn.Close()
	fm.waitState(t, "left", func(_ map[int][]int, _ map[int]bool, n int) bool { return n == 1 })
}

func TestVoiceSpeaking(t *testing.T) {
	ts, _ := newMediaTestServer(t)
	a, _ := ts.login("Alice")
	b, wb := ts.login("Bob")
	a.expect("client.joined")

	type speaking struct {
		ClientID int  `json:"client_id"`
		Speaking bool `json:"speaking"`
	}
	b.notify("voice.speaking", map[string]any{"speaking": true})
	var sp speaking
	json.Unmarshal(a.expect("client.speaking").D, &sp)
	if sp.ClientID != wb.ClientID || !sp.Speaking {
		t.Fatalf("speaking %+v", sp)
	}

	// Muting while speaking resets the indicator for everyone.
	b.send("client.update", map[string]any{"muted": true})
	json.Unmarshal(a.expect("client.speaking").D, &sp)
	if sp.Speaking {
		t.Fatalf("still speaking after mute")
	}
	a.expect("client.updated")

	// While muted, voice.speaking is ignored.
	b.notify("voice.speaking", map[string]any{"speaking": true})
	b.send("client.update", map[string]any{"away": true})
	if m := a.read(); m.T != "client.updated" {
		t.Fatalf("muted client produced %s %s", m.T, m.D)
	}

	// Flooding is dropped silently, not punished with a disconnect.
	b.send("client.update", map[string]any{"muted": false})
	a.expect("client.updated")
	for i := 0; i < 200; i++ {
		b.notify("voice.speaking", map[string]any{"speaking": i%2 == 0})
	}
	b.send("client.update", map[string]any{"away": false})
	if m := b.expect("ok"); m.T != "ok" {
		t.Fatal("flooding client was disconnected")
	}
}
