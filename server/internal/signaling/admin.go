package signaling

import (
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/store"
)

// Administration and moderation (docs/protocol.md §4.3, §9).

const (
	maxReasonLen      = 200
	maxServerNameLen  = 64
	maxWelcomeLen     = 1000
	maxServerClients  = 1024
	maxGroupMembers   = 500
	maxTokenUses      = 1000
	maxBanDurationSec = 10 * 365 * 24 * 3600
)

func noPermission(perm string) *protoError {
	e := perr(CodeNoPermission, "missing permission %s", perm)
	e.Extra = map[string]any{"permission": perm}
	return e
}

// requireLocked checks a server-wide permission.
func (h *Hub) requireLocked(s *session, perm string) error {
	if !h.hasLocked(s, perm) {
		return noPermission(perm)
	}
	return nil
}

// requireInChannelLocked checks perm server-wide or via a channel group.
func (h *Hub) requireInChannelLocked(s *session, perm string, channelID int64) error {
	ok, err := h.hasInChannelLocked(s, perm, channelID)
	if err != nil {
		return err
	}
	if !ok {
		return noPermission(perm)
	}
	return nil
}

// treeErr maps channel tree errors to protocol errors.
func treeErr(err error) error {
	var inv *channels.InvalidError
	switch {
	case err == nil:
		return nil
	case errors.Is(err, channels.ErrNotFound):
		return perr(CodeNotFound, "channel not found")
	case errors.As(err, &inv):
		return perr(CodeBadRequest, "%s", inv.Msg)
	}
	return err
}

func (h *Hub) broadcastReorder(r channels.Reorder) {
	h.broadcastLocked(outMsg{T: "channel.reordered", D: r}, nil)
}

// refreshClientsLocked applies change and then recomputes channel group /
// talk power / can_talk of the given sessions, broadcasting what changed.
func (h *Hub) refreshClientsLocked(list []*session, change func() error) error {
	before := make([]clientInfo, len(list))
	for i, o := range list {
		before[i] = h.clientInfoLocked(o)
	}
	if change != nil {
		if err := change(); err != nil {
			return err
		}
	}
	for i, o := range list {
		before := before[i]
		if cg, err := h.channelGroupLocked(o.uid, h.d.Presence.ChannelOf(o.id)); err == nil {
			o.channelGroup = cg
		}
		after := h.clientInfoLocked(o)
		upd := map[string]any{}
		if before.ChannelGroup != after.ChannelGroup {
			upd["channel_group"] = after.ChannelGroup
		}
		if before.TalkPower != after.TalkPower {
			upd["talk_power"] = after.TalkPower
		}
		if before.CanTalk != after.CanTalk {
			upd["can_talk"] = after.CanTalk
		}
		if len(upd) > 0 {
			upd["client_id"] = o.id
			h.broadcastLocked(outMsg{T: "client.updated", D: upd}, nil)
		}
		if o.speaking && !after.CanTalk {
			o.speaking = false
			h.broadcastLocked(outMsg{T: "client.speaking", D: map[string]any{"client_id": o.id, "speaking": false}}, nil)
		}
	}
	return nil
}

func (h *Hub) sessionsInLocked(channelID int64) []*session {
	var out []*session
	for _, id := range h.d.Presence.Members(channelID) {
		if o := h.sessions[id]; o != nil {
			out = append(out, o)
		}
	}
	return out
}

// ---- channels ----

type channelPropsReq struct {
	ChannelID       int64   `json:"channel_id"`
	ParentID        int64   `json:"parent_id"`
	AfterID         int64   `json:"after_id"`
	Name            *string `json:"name"`
	Topic           *string `json:"topic"`
	Description     *string `json:"description"`
	Password        *string `json:"password"`
	MaxClients      *int    `json:"max_clients"`
	NeededTalkPower *int    `json:"needed_talk_power"`
	CodecBitrate    *int    `json:"codec_bitrate"`
	IsDefault       *bool   `json:"is_default"`
}

func (r channelPropsReq) props() channels.Props {
	return channels.Props{
		Name: r.Name, Topic: r.Topic, Description: r.Description, Password: r.Password,
		MaxClients: r.MaxClients, NeededTalkPower: r.NeededTalkPower, CodecBitrate: r.CodecBitrate, IsDefault: r.IsDefault,
	}
}

func (h *Hub) handleChannelCreate(s *session, env envelope) (any, error) {
	var req channelPropsReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ChannelCreate); err != nil {
		return nil, err
	}
	if req.Name == nil {
		return nil, perr(CodeBadRequest, "name is required")
	}
	if req.IsDefault != nil && *req.IsDefault {
		return nil, perr(CodeBadRequest, "create the channel first, then make it the default")
	}
	ch, reorder, err := h.d.Tree.Create(req.ParentID, req.AfterID, req.props())
	if err != nil {
		return nil, treeErr(err)
	}
	h.broadcastLocked(outMsg{T: "channel.created", D: map[string]any{"channel": ch.Info()}}, nil)
	h.broadcastReorder(reorder)
	h.log.Info("channel created", "by_client_id", s.id, "channel_id", ch.ID, "name", ch.Name, "parent_id", ch.ParentID)
	return map[string]any{"channel_id": ch.ID}, nil
}

func (h *Hub) handleChannelUpdate(s *session, env envelope) (any, error) {
	var req channelPropsReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if _, ok := h.d.Tree.Get(req.ChannelID); !ok {
		return nil, perr(CodeNotFound, "channel %d not found", req.ChannelID)
	}
	if err := h.requireInChannelLocked(s, permissions.ChannelModify, req.ChannelID); err != nil {
		return nil, err
	}
	// Making a channel the default affects the whole server.
	if req.IsDefault != nil {
		if err := h.requireLocked(s, permissions.ChannelModify); err != nil {
			return nil, err
		}
	}
	var ch channels.Channel
	var oldDefault *channels.Channel
	if err := h.refreshClientsLocked(h.sessionsInLocked(req.ChannelID), func() (err error) {
		ch, oldDefault, err = h.d.Tree.Update(req.ChannelID, req.props())
		return treeErr(err)
	}); err != nil {
		return nil, err
	}
	if oldDefault != nil {
		h.broadcastLocked(outMsg{T: "channel.updated", D: map[string]any{"channel": oldDefault.Info()}}, nil)
	}
	h.broadcastLocked(outMsg{T: "channel.updated", D: map[string]any{"channel": ch.Info()}}, nil)
	h.log.Info("channel updated", "by_client_id", s.id, "channel_id", ch.ID, "name", ch.Name)
	return struct{}{}, nil
}

func (h *Hub) handleChannelMove(s *session, env envelope) (any, error) {
	var req channelPropsReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ChannelModify); err != nil {
		return nil, err
	}
	var ch channels.Channel
	var reorders []channels.Reorder
	if err := h.refreshClientsLocked(h.sortedSessionsLocked(), func() (err error) {
		ch, reorders, err = h.d.Tree.Move(req.ChannelID, req.ParentID, req.AfterID)
		if err != nil {
			return treeErr(err)
		}
		h.broadcastLocked(outMsg{T: "channel.updated", D: map[string]any{"channel": ch.Info()}}, nil)
		for _, r := range reorders {
			h.broadcastReorder(r)
		}
		return nil
	}); err != nil {
		return nil, err
	}
	h.log.Info("channel moved", "by_client_id", s.id, "channel_id", ch.ID, "parent_id", ch.ParentID)
	return struct{}{}, nil
}

func (h *Hub) handleChannelDelete(s *session, env envelope) (any, error) {
	var req channelPropsReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ChannelDelete); err != nil {
		return nil, err
	}
	ids, reorder, err := h.d.Tree.Delete(req.ChannelID)
	if err != nil {
		return nil, treeErr(err)
	}
	// Clients inside move to the default channel first (§4.3).
	def := h.d.Tree.Default()
	for _, id := range ids {
		for _, o := range h.sessionsInLocked(id) {
			if err := h.moveLocked(o, def, "channel_deleted", s.id); err != nil {
				return nil, err
			}
		}
	}
	for _, o := range h.sessions {
		for _, id := range ids {
			delete(o.unlocked, id)
		}
	}
	for _, id := range ids {
		h.broadcastLocked(outMsg{T: "channel.deleted", D: map[string]any{"channel_id": id}}, nil)
	}
	h.broadcastReorder(reorder)
	h.log.Info("channel deleted", "by_client_id", s.id, "channel_ids", ids)
	return struct{}{}, nil
}

// ---- moderation ----

type clientTargetReq struct {
	ClientID  int    `json:"client_id"`
	ChannelID int64  `json:"channel_id"`
	Scope     string `json:"scope"`
	Reason    string `json:"reason"`
}

// targetLocked resolves another connected client the caller may act on.
func (h *Hub) targetLocked(s *session, id int) (*session, error) {
	o := h.sessions[id]
	if o == nil {
		return nil, perr(CodeNotFound, "client %d not found", id)
	}
	if o == s {
		return nil, perr(CodeBadRequest, "you cannot do this to yourself")
	}
	if !h.d.Perms.CanActOn(s.serverGroup, o.serverGroup) {
		return nil, perr(CodeNoPermission, "%s is in a higher server group", o.nickname)
	}
	return o, nil
}

func cleanReason(r string) (string, error) {
	r = strings.TrimSpace(r)
	if utf8.RuneCountInString(r) > maxReasonLen {
		return "", perr(CodeBadRequest, "reason too long (max %d)", maxReasonLen)
	}
	return r, nil
}

func (h *Hub) handleClientMove(s *session, env envelope) (any, error) {
	var req clientTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ClientMove); err != nil {
		return nil, err
	}
	o, err := h.targetLocked(s, req.ClientID)
	if err != nil {
		return nil, err
	}
	ch, ok := h.d.Tree.Get(req.ChannelID)
	if !ok {
		return nil, perr(CodeNotFound, "channel %d not found", req.ChannelID)
	}
	if h.d.Presence.ChannelOf(o.id) == ch.ID {
		return nil, perr(CodeInvalidState, "already in that channel")
	}
	if err := h.moveLocked(o, ch, "moved", s.id); err != nil {
		return nil, err
	}
	h.log.Info("client moved", "by_client_id", s.id, "client_id", o.id, "channel_id", ch.ID)
	return struct{}{}, nil
}

func (h *Hub) handleClientKick(s *session, env envelope) (any, error) {
	var req clientTargetReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	reason, err := cleanReason(req.Reason)
	if err != nil {
		return nil, err
	}
	switch req.Scope {
	case "channel":
		o := h.sessions[req.ClientID]
		if o == nil {
			return nil, perr(CodeNotFound, "client %d not found", req.ClientID)
		}
		if err := h.requireInChannelLocked(s, permissions.ClientKickChannel, h.d.Presence.ChannelOf(o.id)); err != nil {
			return nil, err
		}
		if o, err = h.targetLocked(s, req.ClientID); err != nil {
			return nil, err
		}
		def := h.d.Tree.Default()
		if h.d.Presence.ChannelOf(o.id) == def.ID {
			return nil, perr(CodeInvalidState, "the client is already in the default channel")
		}
		if err := h.moveLocked(o, def, "kicked_channel", s.id); err != nil {
			return nil, err
		}
		if reason != "" {
			o.sendMsg(outMsg{T: "notice", D: map[string]any{"kind": "kicked_channel", "by": s.id, "message": reason}})
		}
		h.log.Info("client kicked from channel", "by_client_id", s.id, "client_id", o.id, "reason", reason)
	case "server":
		if err := h.requireLocked(s, permissions.ClientKickServer); err != nil {
			return nil, err
		}
		o, err := h.targetLocked(s, req.ClientID)
		if err != nil {
			return nil, err
		}
		h.disconnectLocked(o, "kicked", reason, nil, s.id, CloseKicked)
		h.log.Info("client kicked from server", "by_client_id", s.id, "client_id", o.id, "uid", o.uid, "reason", reason)
	default:
		return nil, perr(CodeBadRequest, `scope must be "channel" or "server"`)
	}
	return struct{}{}, nil
}

// disconnectLocked removes o for moderation: notice, client.left, close.
func (h *Hub) disconnectLocked(o *session, reason, message string, expiresAt any, by, code int) {
	o.sendMsg(outMsg{T: "disconnect", D: map[string]any{"reason": reason, "message": message, "expires_at": expiresAt}})
	o.leaveReason, o.leaveMessage, o.leaveBy = reason, message, by
	h.removeLocked(o)
	o.closeWith(code, reason)
}

type banAddReq struct {
	ClientID  int    `json:"client_id"`
	UID       string `json:"uid"`
	IP        bool   `json:"ip"`
	Reason    string `json:"reason"`
	DurationS int64  `json:"duration_s"`
}

func (h *Hub) handleBanAdd(s *session, env envelope) (any, error) {
	var req banAddReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ClientBan); err != nil {
		return nil, err
	}
	reason, err := cleanReason(req.Reason)
	if err != nil {
		return nil, err
	}
	if req.DurationS < 0 || req.DurationS > maxBanDurationSec {
		return nil, perr(CodeBadRequest, "invalid duration_s")
	}
	ban := store.Ban{Reason: reason, ByUID: s.uid}
	switch {
	case req.ClientID != 0:
		o, err := h.targetLocked(s, req.ClientID)
		if err != nil {
			return nil, err
		}
		ban.UID, ban.Nickname = o.uid, o.nickname
		if req.IP {
			ban.IP = o.ip
		}
	case req.UID != "":
		if req.UID == s.uid {
			return nil, perr(CodeBadRequest, "you cannot ban yourself")
		}
		id, err := h.d.Store.GetIdentity(req.UID)
		if errors.Is(err, store.ErrNotFound) {
			return nil, perr(CodeNotFound, "unknown identity")
		} else if err != nil {
			return nil, err
		}
		if !h.d.Perms.CanActOn(s.serverGroup, id.ServerGroup) {
			return nil, perr(CodeNoPermission, "that identity is in a higher server group")
		}
		if req.IP {
			return nil, perr(CodeBadRequest, "ip bans need a connected client_id")
		}
		ban.UID, ban.Nickname = id.UID, id.LastNickname
	default:
		return nil, perr(CodeBadRequest, "client_id or uid is required")
	}
	var expires any
	if req.DurationS > 0 {
		ban.ExpiresAt = time.Now().Add(time.Duration(req.DurationS) * time.Second).UnixMilli()
		expires = ban.ExpiresAt
	}
	id, err := h.d.Store.AddBan(ban)
	if err != nil {
		return nil, err
	}
	// Disconnect everyone the ban matches (and the caller may act on).
	for _, o := range h.sortedSessionsLocked() {
		if o == s || !h.d.Perms.CanActOn(s.serverGroup, o.serverGroup) {
			continue
		}
		if o.uid == ban.UID || (ban.IP != "" && o.ip == ban.IP) {
			h.disconnectLocked(o, "banned", reason, expires, s.id, CloseBanned)
		}
	}
	h.log.Info("ban added", "by_client_id", s.id, "ban_id", id, "uid", ban.UID, "ip", ban.IP, "expires_at", ban.ExpiresAt, "reason", reason)
	return map[string]any{"ban_id": id}, nil
}

type banInfo struct {
	ID        int64  `json:"id"`
	UID       string `json:"uid,omitempty"`
	IP        string `json:"ip,omitempty"`
	Nickname  string `json:"nickname,omitempty"`
	Reason    string `json:"reason"`
	CreatedAt int64  `json:"created_at"`
	ExpiresAt *int64 `json:"expires_at"`
	ByUID     string `json:"by_uid"`
}

func (h *Hub) handleBanList(s *session, env envelope) (any, error) {
	if err := h.requireLocked(s, permissions.ClientBan); err != nil {
		return nil, err
	}
	bans, err := h.d.Store.ListBans()
	if err != nil {
		return nil, err
	}
	out := make([]banInfo, len(bans))
	for i, b := range bans {
		out[i] = banInfo{ID: b.ID, UID: b.UID, IP: b.IP, Nickname: b.Nickname, Reason: b.Reason, CreatedAt: b.CreatedAt, ByUID: b.ByUID}
		if b.ExpiresAt != 0 {
			exp := b.ExpiresAt
			out[i].ExpiresAt = &exp
		}
	}
	return map[string]any{"bans": out}, nil
}

func (h *Hub) handleBanRemove(s *session, env envelope) (any, error) {
	var req struct {
		BanID int64 `json:"ban_id"`
	}
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ClientBan); err != nil {
		return nil, err
	}
	if err := h.d.Store.RemoveBan(req.BanID); errors.Is(err, store.ErrNotFound) {
		return nil, perr(CodeNotFound, "ban %d not found", req.BanID)
	} else if err != nil {
		return nil, err
	}
	h.log.Info("ban removed", "by_client_id", s.id, "ban_id", req.BanID)
	return struct{}{}, nil
}

// ---- groups ----

type groupReq struct {
	UID          string `json:"uid"`
	ServerGroup  string `json:"server_group"`
	GroupID      string `json:"group_id"`
	TalkPower    *int   `json:"talk_power"`
	ChannelID    int64  `json:"channel_id"`
	ChannelGroup string `json:"channel_group"`
	Uses         int    `json:"uses"`
}

func (h *Hub) handleGroupAssign(s *session, env envelope) (any, error) {
	var req groupReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.GroupAssign); err != nil {
		return nil, err
	}
	if !permissions.IsServerGroup(req.ServerGroup) {
		return nil, perr(CodeBadRequest, "unknown server group %q", req.ServerGroup)
	}
	if req.UID == s.uid {
		return nil, perr(CodeBadRequest, "you cannot change your own server group")
	}
	id, err := h.d.Store.GetIdentity(req.UID)
	if errors.Is(err, store.ErrNotFound) {
		return nil, perr(CodeNotFound, "unknown identity")
	} else if err != nil {
		return nil, err
	}
	if !h.d.Perms.CanAssign(s.serverGroup, req.ServerGroup) || !h.d.Perms.CanActOn(s.serverGroup, id.ServerGroup) {
		return nil, noPermission(permissions.GroupAssign)
	}
	if err := h.d.Store.SetServerGroup(req.UID, req.ServerGroup); err != nil {
		return nil, err
	}
	h.setServerGroupLocked(req.UID, req.ServerGroup)
	h.log.Info("server group assigned", "by_client_id", s.id, "uid", req.UID, "group", req.ServerGroup)
	return struct{}{}, nil
}

func (h *Hub) handleGroupListMembers(s *session, env envelope) (any, error) {
	var req groupReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.GroupAssign); err != nil {
		return nil, err
	}
	if !permissions.IsServerGroup(req.ServerGroup) {
		return nil, perr(CodeBadRequest, "unknown server group %q", req.ServerGroup)
	}
	members, err := h.d.Store.GroupMembers(req.ServerGroup, maxGroupMembers)
	if err != nil {
		return nil, err
	}
	return map[string]any{"members": members}, nil
}

func (h *Hub) handleGroupUpdate(s *session, env envelope) (any, error) {
	var req groupReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.GroupModify); err != nil {
		return nil, err
	}
	if !permissions.IsServerGroup(req.GroupID) {
		return nil, perr(CodeBadRequest, "unknown server group %q", req.GroupID)
	}
	if req.TalkPower == nil || *req.TalkPower < 0 || *req.TalkPower > 1000 {
		return nil, perr(CodeBadRequest, "talk_power must be 0-1000")
	}
	if err := h.d.Store.SetGroupTalkPower(req.GroupID, *req.TalkPower); err != nil {
		return nil, err
	}
	h.refreshClientsLocked(h.sortedSessionsLocked(), func() error {
		h.d.Perms.SetTalkPower(req.GroupID, *req.TalkPower)
		h.broadcastLocked(outMsg{T: "groups.updated", D: map[string]any{"server_groups": h.d.Perms.Groups()}}, nil)
		return nil
	})
	h.log.Info("group talk power changed", "by_client_id", s.id, "group", req.GroupID, "talk_power", *req.TalkPower)
	return struct{}{}, nil
}

func (h *Hub) handleChannelGroupAssign(s *session, env envelope) (any, error) {
	var req groupReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if _, ok := h.d.Tree.Get(req.ChannelID); !ok {
		return nil, perr(CodeNotFound, "channel %d not found", req.ChannelID)
	}
	if !permissions.IsChannelGroup(req.ChannelGroup) {
		return nil, perr(CodeBadRequest, "unknown channel group %q", req.ChannelGroup)
	}
	// group.assign may give any channel group; a channel admin of the channel
	// (or an ancestor) may make operators and members.
	if !h.hasLocked(s, permissions.GroupAssign) {
		isCA, err := h.isChannelAdminLocked(s, req.ChannelID)
		if err != nil {
			return nil, err
		}
		if !isCA || req.ChannelGroup == permissions.ChannelAdmin {
			return nil, noPermission(permissions.GroupAssign)
		}
		if cur, err := h.d.Store.ChannelGroup(req.UID, req.ChannelID); err != nil {
			return nil, err
		} else if cur == permissions.ChannelAdmin {
			return nil, noPermission(permissions.GroupAssign)
		}
	}
	if _, err := h.d.Store.GetIdentity(req.UID); errors.Is(err, store.ErrNotFound) {
		return nil, perr(CodeNotFound, "unknown identity")
	} else if err != nil {
		return nil, err
	}
	var affected []*session
	for _, o := range h.sortedSessionsLocked() {
		if o.uid == req.UID {
			affected = append(affected, o)
		}
	}
	if err := h.refreshClientsLocked(affected, func() error {
		return h.d.Store.SetChannelGroup(req.UID, req.ChannelID, req.ChannelGroup)
	}); err != nil {
		return nil, err
	}
	h.log.Info("channel group assigned", "by_client_id", s.id, "uid", req.UID, "channel_id", req.ChannelID, "group", req.ChannelGroup)
	return struct{}{}, nil
}

// isChannelAdminLocked reports whether s is channel admin of channelID or an ancestor.
func (h *Hub) isChannelAdminLocked(s *session, channelID int64) (bool, error) {
	for _, id := range append([]int64{channelID}, h.d.Tree.Ancestors(channelID)...) {
		g, err := h.d.Store.ChannelGroup(s.uid, id)
		if err != nil {
			return false, err
		}
		if g == permissions.ChannelAdmin {
			return true, nil
		}
	}
	return false, nil
}

func (h *Hub) handlePrivilegeCreate(s *session, env envelope) (any, error) {
	var req groupReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.PrivilegeCreate); err != nil {
		return nil, err
	}
	if !h.d.Perms.CanAssign(s.serverGroup, req.ServerGroup) {
		return nil, perr(CodeBadRequest, "invalid server group %q", req.ServerGroup)
	}
	uses := req.Uses
	if uses == 0 {
		uses = 1
	}
	if uses < 1 || uses > maxTokenUses {
		return nil, perr(CodeBadRequest, "uses must be 1-%d", maxTokenUses)
	}
	token, hash, err := auth.NewPrivilegeToken()
	if err != nil {
		return nil, err
	}
	if err := h.d.Store.CreatePrivilegeToken(hash, req.ServerGroup, uses); err != nil {
		return nil, err
	}
	h.log.Info("privilege token created", "by_client_id", s.id, "group", req.ServerGroup, "uses", uses)
	return map[string]any{"token": token}, nil
}

// ---- server ----

type serverUpdateReq struct {
	Name           *string `json:"name"`
	WelcomeMessage *string `json:"welcome_message"`
	Password       *string `json:"password"`
	MaxClients     *int    `json:"max_clients"`
}

func (h *Hub) handleServerUpdate(s *session, env envelope) (any, error) {
	var req serverUpdateReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	if err := h.requireLocked(s, permissions.ServerModify); err != nil {
		return nil, err
	}
	cfg := h.d.Config
	next := cfg.Server
	if req.Name != nil {
		n := strings.TrimSpace(*req.Name)
		if n == "" || utf8.RuneCountInString(n) > maxServerNameLen {
			return nil, perr(CodeBadRequest, "name must be 1-%d characters", maxServerNameLen)
		}
		next.Name = n
	}
	if req.WelcomeMessage != nil {
		if utf8.RuneCountInString(*req.WelcomeMessage) > maxWelcomeLen {
			return nil, perr(CodeBadRequest, "welcome message too long (max %d)", maxWelcomeLen)
		}
		next.WelcomeMessage = strings.TrimSpace(*req.WelcomeMessage)
	}
	if req.Password != nil {
		if len(*req.Password) > 128 {
			return nil, perr(CodeBadRequest, "password too long")
		}
		next.Password = *req.Password
	}
	if req.MaxClients != nil {
		if *req.MaxClients < 1 || *req.MaxClients > maxServerClients {
			return nil, perr(CodeBadRequest, "max_clients must be 1-%d", maxServerClients)
		}
		next.MaxClients = *req.MaxClients
	}
	prev := cfg.Server
	cfg.Server = next
	if err := cfg.Save(); err != nil {
		cfg.Server = prev
		return nil, err
	}
	h.broadcastLocked(outMsg{T: "server.updated", D: map[string]any{
		"name": next.Name, "welcome_message": next.WelcomeMessage, "max_clients": next.MaxClients,
	}}, nil)
	h.log.Info("server settings changed", "by_client_id", s.id, "name", next.Name, "max_clients", next.MaxClients,
		"password_changed", req.Password != nil)
	return struct{}{}, nil
}

// adminHandlers are merged into the handler table.
var adminHandlers = map[string]handler{
	"channel.create":       (*Hub).handleChannelCreate,
	"channel.update":       (*Hub).handleChannelUpdate,
	"channel.move":         (*Hub).handleChannelMove,
	"channel.delete":       (*Hub).handleChannelDelete,
	"client.move":          (*Hub).handleClientMove,
	"client.kick":          (*Hub).handleClientKick,
	"ban.add":              (*Hub).handleBanAdd,
	"ban.list":             (*Hub).handleBanList,
	"ban.remove":           (*Hub).handleBanRemove,
	"group.assign":         (*Hub).handleGroupAssign,
	"group.list_members":   (*Hub).handleGroupListMembers,
	"group.update":         (*Hub).handleGroupUpdate,
	"channel_group.assign": (*Hub).handleChannelGroupAssign,
	"privilege.create":     (*Hub).handlePrivilegeCreate,
	"server.update":        (*Hub).handleServerUpdate,
}

func init() {
	for k, v := range adminHandlers {
		if _, dup := handlers[k]; dup {
			panic("duplicate handler " + k)
		}
		handlers[k] = v
	}

}
