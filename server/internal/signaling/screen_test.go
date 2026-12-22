package signaling

import (
	"encoding/json"
	"testing"

	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/sfu"
)

func TestScreenShare(t *testing.T) {
	ts, fm := newMediaTestServer(t)
	a, wa := ts.login("Alice")
	b, wb := ts.login("Bob")
	a.expect("client.joined")
	A, B := wa.ClientID, wb.ClientID
	lobby, gaming := wa.Server.DefaultChannelID, wa.Channels[1].ID
	start := map[string]any{"simulcast": true, "width": 1920, "height": 1080, "fps": 30}

	a.send("screen.start", map[string]any{"width": 0, "height": 1080, "fps": 30})
	if m := a.expect("error"); errCode(m) != CodeBadRequest {
		t.Fatalf("invalid size: %s", m.D)
	}
	a.send("screen.start", start)
	if m := a.read(); m.T != "screen.started" {
		t.Fatalf("expected screen.started before ok, got %s", m.T)
	}
	a.expect("ok")
	var started struct {
		ClientID  int   `json:"client_id"`
		ChannelID int64 `json:"channel_id"`
		Simulcast bool
		Width     int
	}
	json.Unmarshal(b.expect("screen.started").D, &started)
	if started.ClientID != A || started.ChannelID != lobby || !started.Simulcast || started.Width != 1920 {
		t.Fatalf("started %+v", started)
	}
	a.send("screen.start", start)
	if m := a.expect("error"); errCode(m) != CodeInvalidState {
		t.Fatalf("double start: %s", m.D)
	}

	// A late joiner sees the share in the snapshot.
	_, wc := ts.login("Carol")
	for _, c := range wc.Clients {
		if c.ClientID == A && (!c.ScreenSharing || c.Screen == nil || c.Screen.Height != 1080) {
			t.Fatalf("welcome client %+v", c)
		}
	}

	// Subscribe / quality / keyframe.
	b.send("screen.subscribe", map[string]any{"client_id": B})
	if m := b.expect("error"); errCode(m) != CodeNotFound {
		t.Fatalf("subscribe to non-sharer: %s", m.D)
	}
	b.send("screen.subscribe", map[string]any{"client_id": A, "quality": "ultra"})
	if m := b.expect("error"); errCode(m) != CodeBadRequest {
		t.Fatalf("bad quality: %s", m.D)
	}
	b.send("screen.subscribe", map[string]any{"client_id": A, "quality": "medium"})
	b.expect("ok")
	fm.waitState(t, "subscribed", func(map[int][]int, map[int]bool, int) bool { return fm.screenOf(B, A) == "medium" })
	b.send("screen.quality", map[string]any{"client_id": A, "quality": "low"})
	b.expect("ok")
	fm.waitState(t, "quality", func(map[int][]int, map[int]bool, int) bool { return fm.screenOf(B, A) == "low" })
	b.notify("screen.keyframe", map[string]any{"client_id": A})
	b.send("client.update", map[string]any{"away": true})
	b.expect("ok")
	fm.mu.Lock()
	kf := len(fm.keyframes) == 1 && fm.keyframes[0] == [2]int{B, A}
	fm.mu.Unlock()
	if !kf {
		t.Fatalf("keyframe requests %v", fm.keyframes)
	}

	// The viewer leaves the channel: the subscription ends and cannot be
	// renewed from another channel.
	b.send("channel.join", map[string]any{"channel_id": gaming})
	b.expect("ok")
	fm.waitState(t, "viewer moved", func(map[int][]int, map[int]bool, int) bool { return fm.screenOf(B, A) == "" })
	b.send("screen.subscribe", map[string]any{"client_id": A})
	if m := b.expect("error"); errCode(m) != CodeInvalidState {
		t.Fatalf("subscribe across channels: %s", m.D)
	}
	b.send("screen.quality", map[string]any{"client_id": A, "quality": "high"})
	if m := b.expect("error"); errCode(m) != CodeInvalidState {
		t.Fatalf("quality without subscription: %s", m.D)
	}

	// The sharer leaves the channel: the share stops for everyone.
	b.send("channel.join", map[string]any{"channel_id": lobby})
	b.expect("ok")
	b.send("screen.subscribe", map[string]any{"client_id": A})
	b.expect("ok")
	a.send("channel.join", map[string]any{"channel_id": gaming})
	var stopped struct {
		ClientID int `json:"client_id"`
	}
	json.Unmarshal(b.expect("screen.stopped").D, &stopped)
	if stopped.ClientID != A {
		t.Fatalf("stopped %+v", stopped)
	}
	fm.waitState(t, "sharer moved", func(map[int][]int, map[int]bool, int) bool { return fm.screenOf(B, A) == "" })
	a.send("screen.stop", nil)
	if m := a.expect("error"); errCode(m) != CodeInvalidState {
		t.Fatalf("stop while not sharing: %s", m.D)
	}

	// Disconnecting while sharing also ends the share.
	a.send("screen.start", start)
	a.expect("ok")
	b.expect("screen.started")
	a.conn.Close()
	b.expect("screen.stopped")
}

func (f *fakeMedia) screenOf(sub, pub int) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.video[sub][sfu.VideoKey{Pub: pub, Kind: sfu.KindScreen}]
}

func (f *fakeMedia) videoOf(sub, pub int, kind string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.video[sub][sfu.VideoKey{Pub: pub, Kind: kind}]
}

func TestCameraAlongsideScreen(t *testing.T) {
	ts, fm := newMediaTestServer(t)
	a, wa := ts.login("Alice")
	b, wb := ts.login("Bob")
	a.expect("client.joined")
	A, B := wa.ClientID, wb.ClientID

	a.send("camera.start", map[string]any{"simulcast": true, "width": 1280, "height": 720, "fps": 30, "stream_id": "cam-stream"})
	st := decodeD[struct {
		ClientID int `json:"client_id"`
		Width    int
	}](b.expect("camera.started"))
	if st.ClientID != A || st.Width != 1280 {
		t.Fatalf("camera.started %+v", st)
	}
	a.expect("ok")
	fm.mu.Lock()
	kind := fm.kinds["cam-stream"]
	fm.mu.Unlock()
	if kind != sfu.KindCamera {
		t.Fatalf("stream id mapped to %q", kind)
	}
	a.send("screen.start", map[string]any{"width": 1920, "height": 1080, "fps": 15, "stream_id": "scr-stream"})
	a.expect("ok")

	// Late joiner sees both.
	_, wc := ts.login("Carol")
	for _, c := range wc.Clients {
		if c.ClientID == A && (!c.CameraSharing || c.Camera == nil || !c.ScreenSharing) {
			t.Fatalf("welcome %+v", c)
		}
	}

	// Watching the camera does not subscribe the screen.
	b.send("camera.subscribe", map[string]any{"client_id": A, "quality": "low"})
	b.expect("ok")
	fm.waitState(t, "camera subscribed", func(map[int][]int, map[int]bool, int) bool {
		return fm.videoOf(B, A, sfu.KindCamera) == "low" && fm.videoOf(B, A, sfu.KindScreen) == ""
	})
	b.notify("camera.keyframe", map[string]any{"client_id": A})
	b.send("client.update", map[string]any{"away": true})
	b.expect("ok")
	fm.mu.Lock()
	kk := len(fm.keyframeKinds) == 1 && fm.keyframeKinds[0] == sfu.KindCamera
	fm.mu.Unlock()
	if !kk {
		t.Fatalf("keyframe kinds %v", fm.keyframeKinds)
	}

	// Stopping the camera keeps the screen share.
	a.send("camera.stop", nil)
	b.expect("camera.stopped")
	fm.waitState(t, "camera stopped", func(map[int][]int, map[int]bool, int) bool { return fm.videoOf(B, A, sfu.KindCamera) == "" })
	b.send("screen.subscribe", map[string]any{"client_id": A})
	b.expect("ok")

	// Guests may use the camera; the permission can be checked per kind.
	if !ts.hub.d.Perms.Has(permissions.Subject{ServerGroup: permissions.Guest}, permissions.CameraShare) {
		t.Fatal("guests should be allowed to use the camera")
	}
}
