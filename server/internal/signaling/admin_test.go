package signaling

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/permissions"
)

// promote makes c a member of group via a privilege token.
func (ts *testServer) promote(c *testClient, group string) {
	ts.t.Helper()
	tok, hash, _ := auth.NewPrivilegeToken()
	if err := ts.store.CreatePrivilegeToken(hash, group, 1); err != nil {
		ts.t.Fatal(err)
	}
	c.send("privilege.redeem", map[string]any{"token": tok})
	c.expect("ok")
}

// reply reads until the response to request id arrives.
func (c *testClient) reply(id int64) inMsg {
	c.t.Helper()
	for i := 0; i < 100; i++ {
		if m := c.read(); m.Re == id {
			return m
		}
	}
	c.t.Fatalf("no reply to request %d", id)
	return inMsg{}
}

func decodeD[T any](m inMsg) T {
	var v T
	json.Unmarshal(m.D, &v)
	return v
}

func expectErr(t *testing.T, c *testClient, code string) {
	t.Helper()
	if m := c.expect("error"); errCode(m) != code {
		t.Fatalf("expected %s, got %s", code, m.D)
	}
}

// expectClose reads until the connection closes and returns the close code.
func expectClose(t *testing.T, c *testClient) int {
	t.Helper()
	c.conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	for {
		var m inMsg
		if err := c.conn.ReadJSON(&m); err != nil {
			if ce, ok := err.(*websocket.CloseError); ok {
				return ce.Code
			}
			t.Fatalf("expected close, got %v", err)
		}
	}
}

func TestChannelAdministration(t *testing.T) {
	ts := newTestServer(t, nil)
	admin, w := ts.login("Admin")
	guest, _ := ts.login("Guest")
	admin.expect("client.joined")
	ts.promote(admin, permissions.Admin)
	lobby := w.Server.DefaultChannelID

	// Guests may not create channels.
	guest.send("channel.create", map[string]any{"parent_id": 0, "name": "Nope"})
	expectErr(t, guest, CodeNoPermission)

	admin.send("channel.create", map[string]any{"parent_id": 0, "name": "Raid", "topic": "Tuesday", "password": "pw", "needed_talk_power": 20})
	created := decodeD[struct {
		Channel struct {
			ID          int64
			Name, Topic string
			HasPassword bool `json:"has_password"`
		}
	}](guest.expect("channel.created"))
	if created.Channel.Name != "Raid" || created.Channel.Topic != "Tuesday" || !created.Channel.HasPassword {
		t.Fatalf("created %+v", created)
	}
	guest.expect("channel.reordered")
	raid := created.Channel.ID
	res := decodeD[struct {
		ChannelID int64 `json:"channel_id"`
	}](admin.expect("ok"))
	if res.ChannelID != raid {
		t.Fatalf("ok %+v", res)
	}
	admin.send("channel.create", map[string]any{"parent_id": 0, "name": "raid"})
	expectErr(t, admin, CodeBadRequest) // duplicate sibling name (case-insensitive)

	// Subchannel and move.
	admin.send("channel.create", map[string]any{"parent_id": raid, "name": "Team A"})
	sub := decodeD[struct {
		ChannelID int64 `json:"channel_id"`
	}](admin.expect("ok")).ChannelID
	admin.send("channel.move", map[string]any{"channel_id": raid, "parent_id": sub})
	expectErr(t, admin, CodeBadRequest) // into its own subtree
	admin.send("channel.move", map[string]any{"channel_id": sub, "parent_id": 0, "after_id": lobby})
	admin.expect("ok")

	// Guest joins Raid (password), then talk power rises above guests.
	guest.send("channel.join", map[string]any{"channel_id": raid, "password": "pw"})
	if m := guest.expect("client.updated"); !strings.Contains(string(m.D), `"can_talk":false`) {
		t.Fatalf("guest with talk power 10 in a channel needing 20: %s", m.D)
	}
	guest.expect("ok")
	admin.send("channel.update", map[string]any{"channel_id": raid, "needed_talk_power": 5, "name": "Raid night"})
	if m := guest.expect("client.updated"); !strings.Contains(string(m.D), `"can_talk":true`) {
		t.Fatalf("after lowering needed talk power: %s", m.D)
	}
	admin.send("channel.update", map[string]any{"channel_id": lobby, "password": "x"})
	expectErr(t, admin, CodeBadRequest) // default channel cannot have a password

	// Chat history goes away with the channel; occupants move to the default.
	guest.send("chat.send", map[string]any{"channel_id": raid, "text": "hi"})
	guest.expect("ok")
	admin.send("channel.delete", map[string]any{"channel_id": lobby})
	expectErr(t, admin, CodeBadRequest)
	admin.send("channel.delete", map[string]any{"channel_id": raid})
	mv := decodeD[struct {
		To     int64 `json:"to_channel_id"`
		Reason string
		By     int
	}](guest.expect("client.moved"))
	if mv.To != lobby || mv.Reason != "channel_deleted" || mv.By != w.ClientID {
		t.Fatalf("moved %+v", mv)
	}
	if del := decodeD[struct {
		ChannelID int64 `json:"channel_id"`
	}](guest.expect("channel.deleted")); del.ChannelID != raid {
		t.Fatalf("deleted %+v", del)
	}
	if msgs, _, _ := ts.store.History(raid, 0, 10); len(msgs) != 0 {
		t.Fatal("chat history of a deleted channel survived")
	}
}

func TestKickAndMove(t *testing.T) {
	ts := newTestServer(t, nil)
	mod, w := ts.login("Mod")
	adm, wa := ts.login("Adm")
	g, wg := ts.login("Guest")
	mod.expect("client.joined")
	ts.promote(mod, permissions.Moderator)
	ts.promote(adm, permissions.Admin)
	gaming := w.Channels[1].ID

	g.send("client.move", map[string]any{"client_id": w.ClientID, "channel_id": gaming})
	expectErr(t, g, CodeNoPermission)
	mod.send("client.move", map[string]any{"client_id": wa.ClientID, "channel_id": gaming})
	expectErr(t, mod, CodeNoPermission) // moderators can't act on admins
	mod.send("client.move", map[string]any{"client_id": wg.ClientID, "channel_id": gaming})
	mv := decodeD[struct {
		Reason string
		By     int
	}](g.expect("client.moved"))
	if mv.Reason != "moved" || mv.By != w.ClientID {
		t.Fatalf("moved %+v", mv)
	}

	// Channel kick: back to the default, with a notice.
	mod.send("client.kick", map[string]any{"client_id": wg.ClientID, "scope": "channel", "reason": "afk"})
	if m := decodeD[struct{ Reason string }](g.expect("client.moved")); m.Reason != "kicked_channel" {
		t.Fatalf("kick moved %+v", m)
	}
	if n := decodeD[struct{ Kind, Message string }](g.expect("notice")); n.Kind != "kicked_channel" || n.Message != "afk" {
		t.Fatalf("notice %+v", n)
	}

	// Server kick.
	mod.send("client.kick", map[string]any{"client_id": wg.ClientID, "scope": "server", "reason": "spam"})
	d := decodeD[struct{ Reason, Message string }](g.expect("disconnect"))
	if d.Reason != "kicked" || d.Message != "spam" {
		t.Fatalf("disconnect %+v", d)
	}
	if code := expectClose(t, g); code != CloseKicked {
		t.Fatalf("close code %d", code)
	}
	left := decodeD[struct {
		ClientID int `json:"client_id"`
		Reason   string
		By       int
		Message  string
	}](adm.expect("client.left"))
	if left.ClientID != wg.ClientID || left.Reason != "kicked" || left.By != w.ClientID || left.Message != "spam" {
		t.Fatalf("left %+v", left)
	}
	mod.send("client.kick", map[string]any{"client_id": w.ClientID, "scope": "server"})
	expectErr(t, mod, CodeBadRequest) // self
}

func TestBans(t *testing.T) {
	ts := newTestServer(t, nil)
	adm, _ := ts.login("Adm")
	g, wg := ts.login("Guest")
	adm.expect("client.joined")
	ts.promote(adm, permissions.Admin)

	g.send("ban.list", nil)
	expectErr(t, g, CodeNoPermission)
	adm.send("ban.add", map[string]any{"client_id": wg.ClientID, "reason": "cheating", "duration_s": 3600})
	d := decodeD[struct {
		Reason    string
		ExpiresAt int64 `json:"expires_at"`
	}](g.expect("disconnect"))
	if d.Reason != "banned" || d.ExpiresAt < time.Now().Add(59*time.Minute).UnixMilli() {
		t.Fatalf("disconnect %+v", d)
	}
	if code := expectClose(t, g); code != CloseBanned {
		t.Fatalf("close code %d", code)
	}
	banID := decodeD[struct {
		BanID int64 `json:"ban_id"`
	}](adm.expect("ok")).BanID

	// The identity can't reconnect.
	c := ts.dial()
	c.priv, c.pubB64 = g.priv, g.pubB64
	if m := c.auth(c.hello("Guest"), ts.fp, ""); errCode(m) != CodeBanned {
		t.Fatalf("banned reconnect: %s %s", m.T, m.D)
	}

	adm.send("ban.list", nil)
	list := decodeD[struct {
		Bans []banInfo `json:"bans"`
	}](adm.expect("ok"))
	if len(list.Bans) != 1 || list.Bans[0].ID != banID || list.Bans[0].Nickname != "Guest" || list.Bans[0].ExpiresAt == nil || list.Bans[0].IP != "" {
		t.Fatalf("ban list %+v", list.Bans)
	}
	adm.send("ban.remove", map[string]any{"ban_id": banID})
	adm.expect("ok")
	adm.send("ban.remove", map[string]any{"ban_id": banID})
	expectErr(t, adm, CodeNotFound)

	c2 := ts.dial()
	c2.priv, c2.pubB64 = g.priv, g.pubB64
	if m := c2.auth(c2.hello("Guest"), ts.fp, ""); m.T != "welcome" {
		t.Fatalf("after unban: %s %s", m.T, m.D)
	}

	// Offline ban by uid.
	adm.send("ban.add", map[string]any{"uid": "unknown-uid"})
	expectErr(t, adm, CodeNotFound)
}

func TestGroupsAndTokens(t *testing.T) {
	ts := newTestServer(t, nil)
	adm, wa := ts.login("Adm")
	b, wb := ts.login("Bob")
	c, wc := ts.login("Carol")
	adm.expect("client.joined")
	adm.expect("client.joined")
	ts.promote(adm, permissions.Admin)
	lobby := wa.Server.DefaultChannelID

	// Assign a server group by uid.
	adm.send("group.assign", map[string]any{"uid": wb.UID, "server_group": "moderator"})
	if p := decodeD[struct{ Permissions []string }](b.expect("permissions.updated")); !strings.Contains(strings.Join(p.Permissions, ","), "client.kick_server") {
		t.Fatalf("moderator permissions %v", p.Permissions)
	}
	adm.expect("ok")
	adm.send("group.assign", map[string]any{"uid": wa.UID, "server_group": "guest"})
	expectErr(t, adm, CodeBadRequest) // own group
	b.send("group.assign", map[string]any{"uid": wc.UID, "server_group": "moderator"})
	expectErr(t, b, CodeNoPermission) // moderators can't assign groups

	adm.send("group.list_members", map[string]any{"server_group": "moderator"})
	mem := decodeD[struct {
		Members []struct {
			UID          string
			LastNickname string `json:"last_nickname"`
		}
	}](adm.expect("ok"))
	if len(mem.Members) != 1 || mem.Members[0].UID != wb.UID || mem.Members[0].LastNickname != "Bob" {
		t.Fatalf("members %+v", mem)
	}

	// Talk power of a group.
	adm.send("group.update", map[string]any{"group_id": "guest", "talk_power": 30})
	gu := decodeD[struct {
		ServerGroups []permissions.ServerGroup `json:"server_groups"`
	}](c.expect("groups.updated"))
	found := false
	for _, g := range gu.ServerGroups {
		found = found || (g.ID == "guest" && g.TalkPower == 30)
	}
	if !found {
		t.Fatalf("groups %+v", gu)
	}
	if u := decodeD[map[string]any](c.expect("client.updated")); u["talk_power"] != float64(30) {
		t.Fatalf("carol talk power %+v", u)
	}
	adm.send("group.update", map[string]any{"group_id": "guest", "talk_power": 5000})
	expectErr(t, adm, CodeBadRequest)

	// Channel group.
	adm.send("channel_group.assign", map[string]any{"uid": wc.UID, "channel_id": lobby, "channel_group": "channel_admin"})
	u := decodeD[map[string]any](b.expect("client.updated"))
	for u["channel_group"] == nil {
		u = decodeD[map[string]any](b.expect("client.updated"))
	}
	if u["channel_group"] != "channel_admin" || u["talk_power"] != float64(75) {
		t.Fatalf("channel group %+v", u)
	}
	// A channel admin may make operators, but not other channel admins.
	c.send("channel_group.assign", map[string]any{"uid": wb.UID, "channel_id": lobby, "channel_group": "operator"})
	c.expect("ok")
	c.send("channel_group.assign", map[string]any{"uid": wb.UID, "channel_id": lobby, "channel_group": "channel_admin"})
	expectErr(t, c, CodeNoPermission)
	// ...and may edit the channel and delete its chat messages.
	c.send("channel.update", map[string]any{"channel_id": lobby, "topic": "welcome"})
	c.expect("ok")

	// Privilege tokens.
	c.send("privilege.create", map[string]any{"server_group": "admin"})
	expectErr(t, c, CodeNoPermission)
	id := adm.send("privilege.create", map[string]any{"server_group": "moderator", "uses": 2})
	tok := decodeD[struct{ Token string }](adm.reply(id)).Token
	c.send("privilege.redeem", map[string]any{"token": tok})
	if r := decodeD[struct {
		ServerGroup string `json:"server_group"`
	}](c.expect("ok")); r.ServerGroup != "moderator" {
		t.Fatalf("redeem %+v", r)
	}
}

func TestServerUpdate(t *testing.T) {
	ts := newTestServer(t, nil)
	adm, _ := ts.login("Adm")
	g, _ := ts.login("Guest")
	adm.expect("client.joined")
	ts.promote(adm, permissions.Admin)

	g.send("server.update", map[string]any{"name": "Mine"})
	expectErr(t, g, CodeNoPermission)
	adm.send("server.update", map[string]any{"max_clients": 0})
	expectErr(t, adm, CodeBadRequest)
	adm.send("server.update", map[string]any{"name": "  Squad HQ ", "welcome_message": "Szia!", "password": "pw", "max_clients": 10})
	u := decodeD[struct {
		Name           string
		WelcomeMessage string `json:"welcome_message"`
		MaxClients     int    `json:"max_clients"`
	}](g.expect("server.updated"))
	if u.Name != "Squad HQ" || u.WelcomeMessage != "Szia!" || u.MaxClients != 10 {
		t.Fatalf("server.updated %+v", u)
	}
	adm.expect("ok")
	data, err := os.ReadFile(ts.cfg.Path())
	if err != nil || !strings.Contains(string(data), `name = "Squad HQ"`) || !strings.Contains(string(data), `password = "pw"`) {
		t.Fatalf("config not saved: %v: %s", err, data)
	}
	// The new password applies to new connections.
	c := ts.dial()
	if m := c.auth(c.hello("New"), ts.fp, ""); errCode(m) != CodeBadServerPassword {
		t.Fatalf("without password: %s %s", m.T, m.D)
	}
}
