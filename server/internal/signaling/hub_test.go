package signaling

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/config"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/store"
)

type testServer struct {
	t     *testing.T
	srv   *httptest.Server
	hub   *Hub
	store *store.Store
	tree  *channels.Tree
	fp    string
	cfg   *config.Config
}

func newTestServer(t *testing.T, mutate func(*config.Config)) *testServer {
	t.Helper()
	cfg, _, err := config.Load(filepath.Join(t.TempDir(), "squadvoice.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if mutate != nil {
		mutate(cfg)
	}
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	tree, err := channels.NewTree(st)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	cert, fp, _, err := auth.LoadOrCreateCert(filepath.Join(dir, "c.pem"), filepath.Join(dir, "k.pem"))
	if err != nil {
		t.Fatal(err)
	}
	hub := NewHub(Deps{
		Config: cfg, Store: st, Tree: tree, Presence: channels.NewPresence(),
		Perms: permissions.NewRegistry(nil), Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
		ServerID: "test-server", Fingerprint: fp, Version: "test",
	})
	srv := httptest.NewUnstartedServer(hub)
	srv.TLS = &tls.Config{Certificates: []tls.Certificate{cert}}
	srv.StartTLS()
	t.Cleanup(srv.Close)
	return &testServer{t: t, srv: srv, hub: hub, store: st, tree: tree, fp: fp, cfg: cfg}
}

type testClient struct {
	t      *testing.T
	conn   *websocket.Conn
	priv   ed25519.PrivateKey
	pubB64 string
	nextID int64
}

func (ts *testServer) dial() *testClient {
	ts.t.Helper()
	d := websocket.Dialer{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
	url := "wss" + strings.TrimPrefix(ts.srv.URL, "https") + "/ws"
	conn, _, err := d.Dial(url, nil)
	if err != nil {
		ts.t.Fatal(err)
	}
	ts.t.Cleanup(func() { conn.Close() })
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	return &testClient{t: ts.t, conn: conn, priv: priv, pubB64: base64.StdEncoding.EncodeToString(pub)}
}

type inMsg struct {
	T  string          `json:"t"`
	Re int64           `json:"re"`
	D  json.RawMessage `json:"d"`
}

func (c *testClient) send(t string, d any) int64 {
	c.t.Helper()
	c.nextID++
	if err := c.conn.WriteJSON(map[string]any{"t": t, "id": c.nextID, "d": d}); err != nil {
		c.t.Fatal(err)
	}
	return c.nextID
}

func (c *testClient) read() inMsg {
	c.t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var m inMsg
	if err := c.conn.ReadJSON(&m); err != nil {
		c.t.Fatalf("read: %v", err)
	}
	return m
}

// expect reads until a message of type typ arrives (skipping others).
func (c *testClient) expect(typ string) inMsg {
	c.t.Helper()
	for i := 0; i < 20; i++ {
		if m := c.read(); m.T == typ {
			return m
		}
	}
	c.t.Fatalf("did not receive %s", typ)
	return inMsg{}
}

func (c *testClient) hello(nick string) challengeResp {
	c.t.Helper()
	c.send("hello", map[string]any{"protocol": 1, "client": "test", "public_key": c.pubB64, "nickname": nick})
	m := c.read()
	if m.T != "auth.challenge" {
		c.t.Fatalf("expected auth.challenge, got %s %s", m.T, m.D)
	}
	var ch challengeResp
	json.Unmarshal(m.D, &ch)
	return ch
}

func (c *testClient) auth(ch challengeResp, fingerprint, password string) inMsg {
	c.t.Helper()
	sig := ed25519.Sign(c.priv, auth.SignedMessage(ch.ServerID, ch.Nonce, fingerprint, c.pubB64))
	c.send("auth", map[string]any{
		"signature": base64.StdEncoding.EncodeToString(sig), "tls_fingerprint": fingerprint, "server_password": password,
	})
	return c.read()
}

func (ts *testServer) login(nick string) (*testClient, welcomeResp) {
	ts.t.Helper()
	c := ts.dial()
	m := c.auth(c.hello(nick), ts.fp, "")
	if m.T != "welcome" {
		ts.t.Fatalf("expected welcome, got %s %s", m.T, m.D)
	}
	var w welcomeResp
	if err := json.Unmarshal(m.D, &w); err != nil {
		ts.t.Fatal(err)
	}
	return c, w
}

func errCode(m inMsg) string {
	var e struct{ Code string }
	json.Unmarshal(m.D, &e)
	return e.Code
}

func TestHandshakeAndWelcome(t *testing.T) {
	ts := newTestServer(t, nil)
	c := ts.dial()
	ch := c.hello("Alice")
	if ch.ServerID != "test-server" || ch.CertFingerprint != ts.fp || ch.PasswordRequired || ch.Nonce == "" {
		t.Fatalf("challenge %+v", ch)
	}
	m := c.auth(ch, ts.fp, "")
	if m.T != "welcome" || m.Re != 2 {
		t.Fatalf("got %s re=%d %s", m.T, m.Re, m.D)
	}
	var w welcomeResp
	json.Unmarshal(m.D, &w)
	if w.ClientID == 0 || len(w.UID) != 27 || w.Nickname != "Alice" || w.MyServerGroup != permissions.Guest {
		t.Fatalf("welcome %+v", w)
	}
	if len(w.Channels) != len(channels.DefaultChannels) || w.Server.DefaultChannelID != w.Channels[0].ID {
		t.Fatalf("channels %+v", w.Channels)
	}
	if len(w.Clients) != 1 || w.Clients[0].ChannelID != w.Server.DefaultChannelID || !w.Clients[0].CanTalk {
		t.Fatalf("clients %+v", w.Clients)
	}
}

func TestHandshakeRejectsMITMFingerprint(t *testing.T) {
	ts := newTestServer(t, nil)
	c := ts.dial()
	m := c.auth(c.hello("Mallory"), "00:11:22", "")
	if m.T != "error" || errCode(m) != CodeAuthFailed {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	c.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, err := c.conn.ReadMessage()
	if ce, ok := err.(*websocket.CloseError); !ok || ce.Code != CloseHandshakeFailed {
		t.Fatalf("expected close 4001, got %v", err)
	}
}

func TestHandshakeBadSignature(t *testing.T) {
	ts := newTestServer(t, nil)
	c := ts.dial()
	ch := c.hello("Eve")
	_, otherPriv, _ := ed25519.GenerateKey(rand.Reader)
	c.priv = otherPriv // sign with a key that doesn't match public_key
	if m := c.auth(ch, ts.fp, ""); errCode(m) != CodeAuthFailed {
		t.Fatalf("got %s %s", m.T, m.D)
	}
}

func TestHandshakeRequiresHelloFirst(t *testing.T) {
	ts := newTestServer(t, nil)
	c := ts.dial()
	c.send("channel.join", map[string]any{"channel_id": 1})
	if m := c.read(); errCode(m) != CodeNotAuthenticated {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	c.send("auth", map[string]any{"signature": "x"})
	if m := c.read(); errCode(m) != CodeBadRequest {
		t.Fatalf("got %s %s", m.T, m.D)
	}
}

func TestHandshakeProtocolVersion(t *testing.T) {
	ts := newTestServer(t, nil)
	c := ts.dial()
	c.send("hello", map[string]any{"protocol": 99, "public_key": c.pubB64, "nickname": "x"})
	if m := c.read(); errCode(m) != CodeProtocolVersion {
		t.Fatalf("got %s %s", m.T, m.D)
	}
}

func TestServerPassword(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.Server.Password = "hunter2" })
	c := ts.dial()
	ch := c.hello("A")
	if !ch.PasswordRequired {
		t.Fatal("password_required not set")
	}
	if m := c.auth(ch, ts.fp, "wrong"); errCode(m) != CodeBadServerPassword {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	c2 := ts.dial()
	if m := c2.auth(c2.hello("B"), ts.fp, "hunter2"); m.T != "welcome" {
		t.Fatalf("got %s %s", m.T, m.D)
	}
}

func TestMaxClients(t *testing.T) {
	ts := newTestServer(t, func(c *config.Config) { c.Server.MaxClients = 1 })
	ts.login("A")
	c := ts.dial()
	if m := c.auth(c.hello("B"), ts.fp, ""); errCode(m) != CodeServerFull {
		t.Fatalf("got %s %s", m.T, m.D)
	}
}

func TestBannedIdentity(t *testing.T) {
	ts := newTestServer(t, nil)
	c := ts.dial()
	pub, _ := auth.ParsePublicKey(c.pubB64)
	if _, err := ts.store.AddBan(store.Ban{UID: auth.UID(pub), Reason: "spam"}); err != nil {
		t.Fatal(err)
	}
	// An expired ban for another identity must not matter.
	if _, err := ts.store.AddBan(store.Ban{UID: "someone-else", ExpiresAt: 1}); err != nil {
		t.Fatal(err)
	}
	if m := c.auth(c.hello("Spammer"), ts.fp, ""); errCode(m) != CodeBanned {
		t.Fatalf("got %s %s", m.T, m.D)
	}
}

func TestPresenceLiveUpdates(t *testing.T) {
	ts := newTestServer(t, nil)
	a, wa := ts.login("Alice")
	b, wb := ts.login("Alice") // same nickname → deduplicated
	if wb.Nickname != "Alice (2)" || len(wb.Clients) != 2 {
		t.Fatalf("second welcome %+v", wb)
	}
	j := a.expect("client.joined")
	var joined struct{ Client clientInfo }
	json.Unmarshal(j.D, &joined)
	if joined.Client.ClientID != wb.ClientID || joined.Client.Nickname != "Alice (2)" {
		t.Fatalf("joined %+v", joined)
	}

	// B joins "Gaming".
	gaming := wa.Channels[1].ID
	id := b.send("channel.join", map[string]any{"channel_id": gaming})
	mv := b.read()
	if mv.T != "client.moved" {
		t.Fatalf("expected event before ok, got %s", mv.T)
	}
	if ok := b.read(); ok.T != "ok" || ok.Re != id {
		t.Fatalf("got %s re=%d", ok.T, ok.Re)
	}
	var moved struct {
		ClientID      int   `json:"client_id"`
		FromChannelID int64 `json:"from_channel_id"`
		ToChannelID   int64 `json:"to_channel_id"`
		Reason        string
	}
	json.Unmarshal(a.expect("client.moved").D, &moved)
	if moved.ClientID != wb.ClientID || moved.ToChannelID != gaming || moved.FromChannelID != wa.Server.DefaultChannelID || moved.Reason != "join" {
		t.Fatalf("moved %+v", moved)
	}
	// Joining the same channel again is invalid_state.
	b.send("channel.join", map[string]any{"channel_id": gaming})
	if m := b.read(); errCode(m) != CodeInvalidState {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	// Unknown channel.
	b.send("channel.join", map[string]any{"channel_id": 9999})
	if m := b.read(); errCode(m) != CodeNotFound {
		t.Fatalf("got %s %s", m.T, m.D)
	}

	// Mute is broadcast.
	b.send("client.update", map[string]any{"muted": true, "nickname": "Bob"})
	var upd map[string]any
	json.Unmarshal(a.expect("client.updated").D, &upd)
	if upd["muted"] != true || upd["nickname"] != "Bob" {
		t.Fatalf("updated %+v", upd)
	}

	// B disconnects → A sees client.left.
	b.conn.Close()
	var left struct {
		ClientID int `json:"client_id"`
		Reason   string
	}
	json.Unmarshal(a.expect("client.left").D, &left)
	if left.ClientID != wb.ClientID || left.Reason != "disconnect" {
		t.Fatalf("left %+v", left)
	}
}

func TestChannelPassword(t *testing.T) {
	ts := newTestServer(t, nil)
	a, w := ts.login("A")
	gaming := w.Channels[1].ID
	pw := "secret"
	if _, _, err := ts.tree.Update(gaming, channels.Props{Password: &pw}); err != nil {
		t.Fatal(err)
	}
	a.send("channel.join", map[string]any{"channel_id": gaming})
	if m := a.read(); errCode(m) != CodeBadChannelPassword {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	a.send("channel.join", map[string]any{"channel_id": gaming, "password": "secret"})
	a.expect("client.moved")
	a.expect("ok")
	// Rejoining after leaving needs no password in the same session.
	a.send("channel.join", map[string]any{"channel_id": w.Server.DefaultChannelID})
	a.expect("ok")
	a.send("channel.join", map[string]any{"channel_id": gaming})
	a.expect("ok")
}

func TestPrivilegeRedeem(t *testing.T) {
	ts := newTestServer(t, nil)
	tok, hash, _ := auth.NewPrivilegeToken()
	if err := ts.store.CreatePrivilegeToken(hash, permissions.Admin, 1); err != nil {
		t.Fatal(err)
	}
	a, wa := ts.login("A")
	b, _ := ts.login("B")
	a.expect("client.joined")

	b.send("privilege.redeem", map[string]any{"token": "sv-wrong"})
	if m := b.read(); errCode(m) != CodeNotFound {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	a.send("privilege.redeem", map[string]any{"token": tok})
	var perms struct{ Permissions []string }
	json.Unmarshal(a.expect("permissions.updated").D, &perms)
	if len(perms.Permissions) < 10 {
		t.Fatalf("admin perms %v", perms.Permissions)
	}
	var upd map[string]any
	json.Unmarshal(b.expect("client.updated").D, &upd)
	if upd["server_group"] != permissions.Admin || int(upd["client_id"].(float64)) != wa.ClientID || upd["talk_power"].(float64) != 100 {
		t.Fatalf("updated %+v", upd)
	}
	// Token is single-use.
	b.send("privilege.redeem", map[string]any{"token": tok})
	if m := b.expect("error"); errCode(m) != CodeNotFound {
		t.Fatalf("got %s", m.D)
	}
	// Group persists across reconnects.
	pub, _ := auth.ParsePublicKey(a.pubB64)
	g, _ := ts.store.TouchIdentity(auth.UID(pub), a.pubB64, "A", permissions.Guest)
	if g != permissions.Admin {
		t.Fatalf("persisted group %q", g)
	}
}

func TestUnknownTypeAndPing(t *testing.T) {
	ts := newTestServer(t, nil)
	a, _ := ts.login("A")
	a.send("does.not.exist", nil)
	if m := a.read(); errCode(m) != CodeUnknownType {
		t.Fatalf("got %s %s", m.T, m.D)
	}
	a.conn.WriteJSON(map[string]any{"t": "ping"})
	if m := a.read(); m.T != "pong" {
		t.Fatalf("got %s", m.T)
	}
}
