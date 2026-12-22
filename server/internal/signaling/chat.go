package signaling

import (
	"errors"
	"unicode/utf8"

	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/chat"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/store"
)

const maxClientNonceLen = 64

// canReadLocked implements chat visibility (§6.2): no password, joined during
// this session, or permission to ignore channel passwords.
func (h *Hub) canReadLocked(s *session, ch channels.Channel) bool {
	return ch.PasswordHash == "" || s.unlocked[ch.ID] || h.hasLocked(s, permissions.ChannelJoinIgnorePassword)
}

// readableChannelLocked resolves a channel the caller may read.
func (h *Hub) readableChannelLocked(s *session, id int64) (channels.Channel, error) {
	ch, ok := h.d.Tree.Get(id)
	if !ok {
		return ch, perr(CodeNotFound, "channel %d not found", id)
	}
	if !h.canReadLocked(s, ch) {
		e := perr(CodeNoPermission, "join the channel first to read its chat")
		e.Extra = map[string]any{"permission": permissions.ChannelJoinIgnorePassword}
		return ch, e
	}
	return ch, nil
}

type chatSendReq struct {
	ChannelID   int64  `json:"channel_id"`
	Text        string `json:"text"`
	ClientNonce string `json:"client_nonce"`
}

type chatHistoryReq struct {
	ChannelID int64 `json:"channel_id"`
	BeforeID  int64 `json:"before_id"`
	Limit     int   `json:"limit"`
}

type chatDeleteReq struct {
	MessageID int64 `json:"message_id"`
}

func (h *Hub) handleChatSend(s *session, env envelope) (any, error) {
	var req chatSendReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	ch, err := h.readableChannelLocked(s, req.ChannelID)
	if err != nil {
		return nil, err
	}
	text, err := chat.Normalize(req.Text)
	if err != nil {
		return nil, perr(CodeBadRequest, "%v", err)
	}
	if utf8.RuneCountInString(req.ClientNonce) > maxClientNonceLen {
		return nil, perr(CodeBadRequest, "client_nonce too long")
	}
	// Only valid messages count against the limit.
	if !s.chatBucket.take() {
		e := perr(CodeRateLimited, "you are sending messages too fast")
		e.Extra = map[string]any{"retry_after_ms": 1000}
		return nil, e
	}
	m, err := h.d.Store.InsertMessage(ch.ID, s.uid, s.nickname, text)
	if err != nil {
		return nil, err
	}
	for _, o := range h.sortedSessionsLocked() {
		if !h.canReadLocked(o, ch) {
			continue
		}
		d := map[string]any{"message": m}
		if o == s && req.ClientNonce != "" {
			d["client_nonce"] = req.ClientNonce
		}
		o.sendMsg(outMsg{T: "chat.message", D: d})
	}
	return map[string]any{"message_id": m.ID}, nil
}

func (h *Hub) handleChatHistory(s *session, env envelope) (any, error) {
	var req chatHistoryReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	ch, err := h.readableChannelLocked(s, req.ChannelID)
	if err != nil {
		return nil, err
	}
	msgs, more, err := h.d.Store.History(ch.ID, req.BeforeID, chat.ClampLimit(req.Limit))
	if err != nil {
		return nil, err
	}
	return map[string]any{"messages": msgs, "has_more": more}, nil
}

func (h *Hub) handleChatDelete(s *session, env envelope) (any, error) {
	var req chatDeleteReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	m, err := h.d.Store.GetMessage(req.MessageID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, perr(CodeNotFound, "message %d not found", req.MessageID)
	}
	if err != nil {
		return nil, err
	}
	ch, ok := h.d.Tree.Get(m.ChannelID)
	if !ok {
		return nil, perr(CodeNotFound, "message %d not found", req.MessageID)
	}
	allowed, err := h.hasInChannelLocked(s, permissions.ChatDelete, ch.ID)
	if err != nil {
		return nil, err
	}
	if !allowed {
		e := perr(CodeNoPermission, "you may not delete messages here")
		e.Extra = map[string]any{"permission": permissions.ChatDelete}
		return nil, e
	}
	if err := h.d.Store.DeleteMessage(m.ID); err != nil {
		return nil, err
	}
	ev := outMsg{T: "chat.deleted", D: map[string]any{"channel_id": ch.ID, "message_id": m.ID}}
	for _, o := range h.sortedSessionsLocked() {
		if h.canReadLocked(o, ch) {
			o.sendMsg(ev)
		}
	}
	h.log.Info("chat message deleted", "by_client_id", s.id, "message_id", m.ID, "channel_id", ch.ID)
	return struct{}{}, nil
}

// hasInChannelLocked checks perm server-wide or through the caller's channel
// group on channelID or an ancestor (e.g. channel_admin may moderate the chat
// of its channel and subchannels).
func (h *Hub) hasInChannelLocked(s *session, perm string, channelID int64) (bool, error) {
	ancestors := h.d.Tree.Ancestors(channelID)
	sub := permissions.Subject{ServerGroup: s.serverGroup, ChannelGroups: map[int64]string{}}
	for _, id := range append([]int64{channelID}, ancestors...) {
		g, err := h.d.Store.ChannelGroup(s.uid, id)
		if err != nil {
			return false, err
		}
		if g != "" {
			sub.ChannelGroups[id] = g
		}
	}
	return h.d.Perms.HasInChannel(sub, perm, channelID, ancestors), nil
}
