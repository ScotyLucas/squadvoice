package signaling

import (
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"squadvoice/server/internal/auth"
	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/chat"
	"squadvoice/server/internal/permissions"
	"squadvoice/server/internal/store"
)

const (
	maxNicknameLen    = 32
	maxAwayMessageLen = 80
)

// ---- handshake ----

// failHandshake sends an error response and closes with 4001.
func (h *Hub) failHandshake(s *session, re int64, e *protoError) (any, error) {
	s.replyErr(re, e)
	s.state = stateClosed
	s.closeWith(CloseHandshakeFailed, e.Code)
	return handled, nil
}

func (h *Hub) handleHello(s *session, env envelope) (any, error) {
	if s.state != stateNew {
		return h.failHandshake(s, env.ID, perr(CodeBadRequest, "unexpected hello"))
	}
	var req helloReq
	if err := decode(env, &req); err != nil {
		return h.failHandshake(s, env.ID, err.(*protoError))
	}
	if req.Protocol != ProtocolVersion {
		e := perr(CodeProtocolVersion, "unsupported protocol version %d", req.Protocol)
		e.Extra = map[string]any{"supported": []int{ProtocolVersion}}
		return h.failHandshake(s, env.ID, e)
	}
	nick, err := validateNickname(req.Nickname)
	if err != nil {
		return h.failHandshake(s, env.ID, err.(*protoError))
	}
	ch, err := auth.NewChallenge(h.d.ServerID, req.PublicKey)
	if err != nil {
		return h.failHandshake(s, env.ID, perr(CodeBadRequest, "invalid public_key"))
	}
	s.challenge = ch
	s.helloNick = nick
	s.state = stateChallenged
	s.reply(env.ID, "auth.challenge", challengeResp{
		Nonce:            ch.Nonce,
		ServerID:         h.d.ServerID,
		ServerName:       h.d.Config.Server.Name,
		CertFingerprint:  h.d.Fingerprint,
		PasswordRequired: h.d.Config.Server.Password != "",
		Protocol:         ProtocolVersion,
	})
	return handled, nil
}

func (h *Hub) handleAuth(s *session, env envelope) (any, error) {
	if s.state != stateChallenged {
		return h.failHandshake(s, env.ID, perr(CodeBadRequest, "auth before hello"))
	}
	var req authReq
	if err := decode(env, &req); err != nil {
		return h.failHandshake(s, env.ID, err.(*protoError))
	}
	if err := s.challenge.Verify(req.Signature, req.TLSFingerprint, h.d.Fingerprint, time.Now()); err != nil {
		h.log.Warn("authentication failed", "ip", s.ip, "err", err)
		return h.failHandshake(s, env.ID, perr(CodeAuthFailed, "%v", err))
	}
	uid := auth.UID(s.challenge.PublicKey)

	ban, err := h.d.Store.FindActiveBan(uid, s.ip)
	if err != nil {
		return nil, err
	}
	if ban != nil {
		e := perr(CodeBanned, "you are banned from this server")
		var exp any
		if ban.ExpiresAt != 0 {
			exp = ban.ExpiresAt
		}
		e.Extra = map[string]any{"reason": ban.Reason, "expires_at": exp}
		h.log.Info("banned client rejected", "uid", uid, "ip", s.ip, "ban_id", ban.ID)
		s.replyErr(env.ID, e)
		s.state = stateClosed
		s.closeWith(CloseBanned, "banned")
		return handled, nil
	}
	if pw := h.d.Config.Server.Password; pw != "" && !auth.PasswordsEqual(req.ServerPassword, pw) {
		h.log.Info("wrong server password", "ip", s.ip, "uid", uid)
		return h.failHandshake(s, env.ID, perr(CodeBadServerPassword, "wrong server password"))
	}

	// Duplicate identity handling.
	if !h.d.Config.Server.AllowDuplicateIdentity {
		for _, o := range h.sessions {
			if o.uid == uid {
				o.sendMsg(outMsg{T: "disconnect", D: map[string]any{"reason": "replaced", "message": "Connected from another location"}})
				h.removeLocked(o)
				o.closeWith(CloseReplaced, "replaced")
			}
		}
	}
	if len(h.sessions) >= h.d.Config.Server.MaxClients {
		return h.failHandshake(s, env.ID, perr(CodeServerFull, "server is full"))
	}

	group, err := h.d.Store.TouchIdentity(uid, s.challenge.PublicKeyB64, s.helloNick, permissions.Guest)
	if err != nil {
		return nil, err
	}
	if !permissions.IsServerGroup(group) {
		group = permissions.Guest
	}

	h.nextID++
	s.id = h.nextID
	s.uid = uid
	s.publicKey = s.challenge.PublicKeyB64
	s.challenge = nil
	s.serverGroup = group
	s.nickname = h.uniqueNicknameLocked(s.helloNick, nil)
	s.state = stateAuthed
	delete(h.pending, s)
	h.sessions[s.id] = s

	def := h.d.Tree.Default()
	h.d.Presence.Set(s.id, def.ID)
	s.unlocked[def.ID] = true
	if s.channelGroup, err = h.channelGroupLocked(s.uid, def.ID); err != nil {
		return nil, err
	}

	if h.d.SFU != nil {
		// Signaling messages from the SFU go straight to this session's
		// queue (non-blocking, no hub lock needed).
		send := func(t string, d any) { s.sendMsg(outMsg{T: t, D: d}) }
		if err := h.d.SFU.AddPeer(s.id, send); err != nil {
			h.log.Error("create media connection", "client_id", s.id, "err", err)
		}
	}
	s.reply(env.ID, "welcome", h.welcomeLocked(s))
	h.broadcastLocked(outMsg{T: "client.joined", D: map[string]any{"client": h.clientInfoLocked(s)}}, s)
	h.log.Info("client connected", "client_id", s.id, "uid", uid, "nickname", s.nickname, "group", group, "ip", s.ip)
	return handled, nil
}

func (h *Hub) welcomeLocked(s *session) welcomeResp {
	chs := h.d.Tree.All()
	infos := make([]channels.Info, len(chs))
	var defID int64
	for i, c := range chs {
		infos[i] = c.Info()
		if c.IsDefault {
			defID = c.ID
		}
	}
	sessions := h.sortedSessionsLocked()
	clients := make([]clientInfo, len(sessions))
	for i, o := range sessions {
		clients[i] = h.clientInfoLocked(o)
	}
	return welcomeResp{
		ClientID: s.id,
		UID:      s.uid,
		Nickname: s.nickname,
		Server: serverInfo{
			Name:             h.d.Config.Server.Name,
			WelcomeMessage:   h.d.Config.Server.WelcomeMessage,
			MaxClients:       h.d.Config.Server.MaxClients,
			Version:          h.d.Version,
			DefaultChannelID: defID,
			MaxChatLength:    chat.MaxLength,
		},
		Permissions:   h.d.Perms.ServerPermissions(s.serverGroup),
		ServerGroups:  h.d.Perms.Groups(),
		MyServerGroup: s.serverGroup,
		Channels:      infos,
		Clients:       clients,
		ICE:           iceConfig{Servers: []any{}, MediaPort: h.mediaPort()},
	}
}

func (h *Hub) channelGroupLocked(uid string, channelID int64) (string, error) {
	g, err := h.d.Store.ChannelGroup(uid, channelID)
	if err != nil {
		return "", err
	}
	if !permissions.IsChannelGroup(g) {
		g = permissions.Member
	}
	return g, nil
}

// ---- nicknames ----

func validateNickname(n string) (string, error) {
	n = strings.TrimSpace(n)
	if n == "" || utf8.RuneCountInString(n) > maxNicknameLen {
		return "", perr(CodeBadRequest, "nickname must be 1-%d characters", maxNicknameLen)
	}
	for _, r := range n {
		if unicode.IsControl(r) || r == 0x200B || r == 0xFEFF {
			return "", perr(CodeBadRequest, "nickname contains invalid characters")
		}
	}
	return n, nil
}

// uniqueNicknameLocked appends " (2)", " (3)", ... if another session uses n.
func (h *Hub) uniqueNicknameLocked(n string, self *session) string {
	taken := func(c string) bool {
		for _, o := range h.sessions {
			if o != self && strings.EqualFold(o.nickname, c) {
				return true
			}
		}
		return false
	}
	if !taken(n) {
		return n
	}
	for i := 2; ; i++ {
		suffix := fmt.Sprintf(" (%d)", i)
		base := []rune(n)
		if max := maxNicknameLen - utf8.RuneCountInString(suffix); len(base) > max {
			base = base[:max]
		}
		c := string(base) + suffix
		if !taken(c) {
			return c
		}
	}
}

// ---- presence ----

// moveLocked moves s into channel `to` and broadcasts the change.
func (h *Hub) moveLocked(s *session, to channels.Channel, reason string, by int) error {
	before := h.clientInfoLocked(s)
	cg, err := h.channelGroupLocked(s.uid, to.ID)
	if err != nil {
		return err
	}
	// Screen sharing is per channel (§7.4): the own share ends, watched
	// shares are unsubscribed.
	h.stopAllVideoLocked(s)
	clear(s.watching)
	from := h.d.Presence.Set(s.id, to.ID)
	s.channelGroup = cg
	s.unlocked[to.ID] = true
	wasSpeaking := s.speaking
	s.speaking = false

	ev := map[string]any{"client_id": s.id, "from_channel_id": from, "to_channel_id": to.ID, "reason": reason}
	if by != 0 {
		ev["by"] = by
	}
	h.broadcastLocked(outMsg{T: "client.moved", D: ev}, nil)
	if wasSpeaking {
		h.broadcastLocked(outMsg{T: "client.speaking", D: map[string]any{"client_id": s.id, "speaking": false}}, nil)
	}
	after := h.clientInfoLocked(s)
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
		upd["client_id"] = s.id
		h.broadcastLocked(outMsg{T: "client.updated", D: upd}, nil)
	}
	return nil
}

func (h *Hub) handleChannelJoin(s *session, env envelope) (any, error) {
	var req channelJoinReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	ch, ok := h.d.Tree.Get(req.ChannelID)
	if !ok {
		return nil, perr(CodeNotFound, "channel %d not found", req.ChannelID)
	}
	if h.d.Presence.ChannelOf(s.id) == ch.ID {
		return nil, perr(CodeInvalidState, "already in this channel")
	}
	if ch.PasswordHash != "" && !s.unlocked[ch.ID] && !h.hasLocked(s, permissions.ChannelJoinIgnorePassword) {
		if !channels.CheckPassword(ch, req.Password) {
			return nil, perr(CodeBadChannelPassword, "wrong channel password")
		}
	}
	if ch.MaxClients > 0 && h.d.Presence.Count(ch.ID) >= ch.MaxClients && !h.hasLocked(s, permissions.ChannelJoinIgnoreLimit) {
		return nil, perr(CodeChannelFull, "channel is full")
	}
	if err := h.moveLocked(s, ch, "join", 0); err != nil {
		return nil, err
	}
	return struct{}{}, nil
}

// ---- self updates ----

func (h *Hub) handleClientUpdate(s *session, env envelope) (any, error) {
	var req clientUpdateReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	upd := map[string]any{}
	if req.Nickname != nil {
		n, err := validateNickname(*req.Nickname)
		if err != nil {
			return nil, err
		}
		if n != s.nickname {
			n = h.uniqueNicknameLocked(n, s)
			if n != s.nickname {
				s.nickname = n
				upd["nickname"] = n
			}
		}
	}
	if req.AwayMessage != nil {
		m := strings.TrimSpace(*req.AwayMessage)
		if utf8.RuneCountInString(m) > maxAwayMessageLen {
			return nil, perr(CodeBadRequest, "away_message too long (max %d)", maxAwayMessageLen)
		}
		if m != s.awayMessage {
			s.awayMessage = m
			upd["away_message"] = m
		}
	}
	setBool := func(p *bool, field *bool, name string) {
		if p != nil && *p != *field {
			*field = *p
			upd[name] = *p
		}
	}
	setBool(req.Muted, &s.muted, "muted")
	setBool(req.Deafened, &s.deafened, "deafened")
	setBool(req.Away, &s.away, "away")
	if (s.muted || s.deafened) && s.speaking {
		s.speaking = false
		h.broadcastLocked(outMsg{T: "client.speaking", D: map[string]any{"client_id": s.id, "speaking": false}}, nil)
	}
	if len(upd) > 0 {
		upd["client_id"] = s.id
		h.broadcastLocked(outMsg{T: "client.updated", D: upd}, nil)
	}
	return struct{}{}, nil
}

// ---- privileges ----

func (h *Hub) handlePrivilegeRedeem(s *session, env envelope) (any, error) {
	var req privilegeRedeemReq
	if err := decode(env, &req); err != nil {
		return nil, err
	}
	hash := auth.HashToken(req.Token)
	group, err := h.d.Store.RedeemPrivilegeToken(hash, s.uid)
	if errors.Is(err, store.ErrTokenInvalid) {
		h.log.Info("invalid privilege token", "client_id", s.id, "uid", s.uid)
		return nil, perr(CodeNotFound, "invalid or already used token")
	}
	if err != nil {
		return nil, err
	}
	h.log.Info("privilege token redeemed", "client_id", s.id, "uid", s.uid, "group", group)
	if h.d.OnTokenRedeemed != nil {
		h.d.OnTokenRedeemed(hash)
	}
	h.setServerGroupLocked(s.uid, group)
	return map[string]any{"server_group": group}, nil
}

// setServerGroupLocked applies a new server group to every session of uid.
func (h *Hub) setServerGroupLocked(uid, group string) {
	for _, o := range h.sortedSessionsLocked() {
		if o.uid != uid || o.serverGroup == group {
			continue
		}
		before := h.clientInfoLocked(o)
		o.serverGroup = group
		after := h.clientInfoLocked(o)
		upd := map[string]any{"client_id": o.id, "server_group": group}
		if before.TalkPower != after.TalkPower {
			upd["talk_power"] = after.TalkPower
		}
		if before.CanTalk != after.CanTalk {
			upd["can_talk"] = after.CanTalk
		}
		h.broadcastLocked(outMsg{T: "client.updated", D: upd}, nil)
		o.sendMsg(outMsg{T: "permissions.updated", D: map[string]any{"permissions": h.d.Perms.ServerPermissions(group)}})
	}
}
