package signaling

import (
	"encoding/json"
	"strings"
	"testing"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/chat"
	"squadvoice/server/internal/permissions"
)

type chatEvent struct {
	Message     chat.Message `json:"message"`
	ClientNonce string       `json:"client_nonce"`
}

func TestChatSendAndHistory(t *testing.T) {
	ts := newTestServer(t, nil)
	a, wa := ts.login("Alice")
	b, _ := ts.login("Bob")
	a.expect("client.joined")
	lobby := wa.Server.DefaultChannelID

	// Event (with nonce) reaches the sender before the ok.
	id := a.send("chat.send", map[string]any{"channel_id": lobby, "text": "  hello\r\nworld  ", "client_nonce": "n1"})
	m := a.read()
	if m.T != "chat.message" {
		t.Fatalf("expected chat.message before ok, got %s", m.T)
	}
	var ev chatEvent
	json.Unmarshal(m.D, &ev)
	if ev.Message.Text != "hello\nworld" || ev.ClientNonce != "n1" || ev.Message.AuthorNickname != "Alice" || ev.Message.ChannelID != lobby || ev.Message.TS == 0 {
		t.Fatalf("event %+v", ev)
	}
	ok := a.read()
	var res struct {
		MessageID int64 `json:"message_id"`
	}
	json.Unmarshal(ok.D, &res)
	if ok.T != "ok" || ok.Re != id || res.MessageID != ev.Message.ID {
		t.Fatalf("ok %s %s", ok.T, ok.D)
	}

	// Others get it without the nonce.
	var evb chatEvent
	json.Unmarshal(b.expect("chat.message").D, &evb)
	if evb.ClientNonce != "" || evb.Message.ID != ev.Message.ID || evb.Message.AuthorUID != wa.UID {
		t.Fatalf("bob event %+v", evb)
	}

	// Invalid text.
	for _, bad := range []string{"   ", strings.Repeat("x", chat.MaxLength+1), "bell\a"} {
		b.send("chat.send", map[string]any{"channel_id": lobby, "text": bad})
		if m := b.expect("error"); errCode(m) != CodeBadRequest {
			t.Fatalf("text %q: %s", bad, m.D)
		}
	}
	b.send("chat.send", map[string]any{"channel_id": 9999, "text": "x"})
	if m := b.expect("error"); errCode(m) != CodeNotFound {
		t.Fatalf("unknown channel: %s", m.D)
	}

	// Paging: 7 more messages (spaced across two clients to stay under the rate limit).
	for i := 0; i < 7; i++ {
		c := a
		if i%2 == 1 {
			c = b
		}
		c.send("chat.send", map[string]any{"channel_id": lobby, "text": string(rune('a' + i))})
		c.expect("ok")
	}
	type page struct {
		Messages []chat.Message `json:"messages"`
		HasMore  bool           `json:"has_more"`
	}
	b.send("chat.history", map[string]any{"channel_id": lobby, "limit": 5})
	var p1 page
	json.Unmarshal(b.expect("ok").D, &p1)
	if len(p1.Messages) != 5 || !p1.HasMore || p1.Messages[4].Text != "g" || p1.Messages[0].Text != "c" {
		t.Fatalf("page1 %+v", p1)
	}
	b.send("chat.history", map[string]any{"channel_id": lobby, "limit": 5, "before_id": p1.Messages[0].ID})
	var p2 page
	json.Unmarshal(b.expect("ok").D, &p2)
	if len(p2.Messages) != 3 || p2.HasMore || p2.Messages[0].Text != "hello\nworld" || p2.Messages[2].Text != "b" {
		t.Fatalf("page2 %+v", p2)
	}

	// History is persisted: a new connection sees it.
	c, _ := ts.login("Carol")
	c.send("chat.history", map[string]any{"channel_id": lobby})
	var p3 page
	json.Unmarshal(c.expect("ok").D, &p3)
	if len(p3.Messages) != 8 || p3.HasMore {
		t.Fatalf("history for new client: %d messages", len(p3.Messages))
	}
	// An empty channel returns an empty list, not null.
	c.send("chat.history", map[string]any{"channel_id": wa.Channels[1].ID})
	if m := c.expect("ok"); !strings.Contains(string(m.D), `"messages":[]`) {
		t.Fatalf("empty history %s", m.D)
	}
}

func TestChatRateLimit(t *testing.T) {
	ts := newTestServer(t, nil)
	a, wa := ts.login("Alice")
	for i := 0; i < 5; i++ {
		a.send("chat.send", map[string]any{"channel_id": wa.Server.DefaultChannelID, "text": "spam"})
		a.expect("ok")
	}
	a.send("chat.send", map[string]any{"channel_id": wa.Server.DefaultChannelID, "text": "spam"})
	if m := a.expect("error"); errCode(m) != CodeRateLimited {
		t.Fatalf("6th message: %s", m.D)
	}
}

func TestChatVisibility(t *testing.T) {
	ts := newTestServer(t, nil)
	a, wa := ts.login("Alice")
	b, _ := ts.login("Bob")
	a.expect("client.joined")
	secret := wa.Channels[1].ID
	pw := "pw"
	if _, _, err := ts.tree.Update(secret, channels.Props{Password: &pw}); err != nil {
		t.Fatal(err)
	}

	// Without joining, a password channel's chat is closed.
	b.send("chat.history", map[string]any{"channel_id": secret})
	if m := b.expect("error"); errCode(m) != CodeNoPermission {
		t.Fatalf("history: %s", m.D)
	}
	b.send("chat.send", map[string]any{"channel_id": secret, "text": "hi"})
	if m := b.expect("error"); errCode(m) != CodeNoPermission {
		t.Fatalf("send: %s", m.D)
	}

	// Alice joins with the password and writes; Bob must not receive it.
	a.send("channel.join", map[string]any{"channel_id": secret, "password": "pw"})
	a.expect("ok")
	a.send("chat.send", map[string]any{"channel_id": secret, "text": "private"})
	a.expect("ok")
	b.send("chat.send", map[string]any{"channel_id": wa.Server.DefaultChannelID, "text": "public"})
	for {
		m := b.read()
		if m.T == "chat.message" {
			var ev chatEvent
			json.Unmarshal(m.D, &ev)
			if ev.Message.Text == "private" {
				t.Fatal("bob received a message from a password channel he never joined")
			}
		}
		if m.T == "ok" {
			break
		}
	}
	// After leaving, Alice can still read it during this session.
	a.send("channel.join", map[string]any{"channel_id": wa.Server.DefaultChannelID})
	a.expect("ok")
	a.send("chat.history", map[string]any{"channel_id": secret})
	if m := a.expect("ok"); !strings.Contains(string(m.D), "private") {
		t.Fatalf("alice history %s", m.D)
	}
}

func TestChatDelete(t *testing.T) {
	ts := newTestServer(t, nil)
	tok, hash, _ := auth.NewPrivilegeToken()
	if err := ts.store.CreatePrivilegeToken(hash, permissions.Moderator, 1); err != nil {
		t.Fatal(err)
	}
	mod, wm := ts.login("Mod")
	g, _ := ts.login("Guest")
	mod.expect("client.joined")
	lobby := wm.Server.DefaultChannelID

	g.send("chat.send", map[string]any{"channel_id": lobby, "text": "rude"})
	var res struct {
		MessageID int64 `json:"message_id"`
	}
	json.Unmarshal(g.expect("ok").D, &res)

	// Guests may not delete (not even their own message, v1).
	g.send("chat.delete", map[string]any{"message_id": res.MessageID})
	if m := g.expect("error"); errCode(m) != CodeNoPermission {
		t.Fatalf("guest delete: %s", m.D)
	}
	mod.send("privilege.redeem", map[string]any{"token": tok})
	mod.expect("ok")
	mod.send("chat.delete", map[string]any{"message_id": res.MessageID})
	var del struct {
		ChannelID int64 `json:"channel_id"`
		MessageID int64 `json:"message_id"`
	}
	json.Unmarshal(g.expect("chat.deleted").D, &del)
	if del.MessageID != res.MessageID || del.ChannelID != lobby {
		t.Fatalf("deleted %+v", del)
	}
	mod.expect("ok")
	mod.send("chat.delete", map[string]any{"message_id": res.MessageID})
	if m := mod.expect("error"); errCode(m) != CodeNotFound {
		t.Fatalf("second delete: %s", m.D)
	}
}
