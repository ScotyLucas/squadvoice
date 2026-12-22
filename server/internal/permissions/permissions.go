// Package permissions defines server groups, channel groups, permissions and
// talk power (docs/protocol.md §9.1).
package permissions

import (
	"sort"
	"sync"
)

// Permission names.
const (
	ChannelCreate             = "channel.create"
	ChannelModify             = "channel.modify"
	ChannelDelete             = "channel.delete"
	ChannelJoinIgnorePassword = "channel.join_ignore_password"
	ChannelJoinIgnoreLimit    = "channel.join_ignore_limit"
	ClientMove                = "client.move"
	ClientKickChannel         = "client.kick_channel"
	ClientKickServer          = "client.kick_server"
	ClientBan                 = "client.ban"
	ChatDelete                = "chat.delete"
	ScreenShare               = "screen.share"
	CameraShare               = "camera.share"
	GroupAssign               = "group.assign"
	GroupModify               = "group.modify"
	PrivilegeCreate           = "privilege.create"
	ServerModify              = "server.modify"
)

// Server group ids.
const (
	Admin     = "admin"
	Moderator = "moderator"
	Guest     = "guest"
)

// Channel group ids.
const (
	ChannelAdmin = "channel_admin"
	Operator     = "operator"
	Member       = "member"
)

// ServerGroup is a server-wide group.
type ServerGroup struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	TalkPower   int    `json:"talk_power"`
	rank        int
	permissions []string
}

// ChannelGroup is a per-channel group.
type ChannelGroup struct {
	ID          string
	TalkPower   int
	permissions []string // granted within the channel and its subchannels
}

var defaultServerGroups = []ServerGroup{
	{ID: Admin, Name: "Admin", TalkPower: 100, rank: 3, permissions: []string{
		ChannelCreate, ChannelModify, ChannelDelete, ChannelJoinIgnorePassword, ChannelJoinIgnoreLimit,
		ClientMove, ClientKickChannel, ClientKickServer, ClientBan, ChatDelete, ScreenShare, CameraShare,
		GroupAssign, GroupModify, PrivilegeCreate, ServerModify,
	}},
	{ID: Moderator, Name: "Moderator", TalkPower: 75, rank: 2, permissions: []string{
		ChannelCreate, ChannelModify, ChannelJoinIgnorePassword, ChannelJoinIgnoreLimit,
		ClientMove, ClientKickChannel, ClientKickServer, ClientBan, ChatDelete, ScreenShare, CameraShare,
	}},
	{ID: Guest, Name: "Guest", TalkPower: 10, rank: 1, permissions: []string{ScreenShare, CameraShare}},
}

var channelGroups = map[string]ChannelGroup{
	ChannelAdmin: {ID: ChannelAdmin, TalkPower: 75, permissions: []string{ChannelModify, ClientKickChannel, ChatDelete}},
	Operator:     {ID: Operator, TalkPower: 50},
	Member:       {ID: Member, TalkPower: 0},
}

// IsServerGroup reports whether id names a server group.
func IsServerGroup(id string) bool {
	for _, g := range defaultServerGroups {
		if g.ID == id {
			return true
		}
	}
	return false
}

// IsChannelGroup reports whether id names a channel group.
func IsChannelGroup(id string) bool {
	_, ok := channelGroups[id]
	return ok
}

// Registry holds the server groups with their (possibly overridden) talk power.
// It is safe for concurrent use.
type Registry struct {
	mu     sync.RWMutex
	groups map[string]*ServerGroup
}

// NewRegistry returns the default groups with talk power overrides applied.
func NewRegistry(talkPowerOverrides map[string]int) *Registry {
	r := &Registry{groups: map[string]*ServerGroup{}}
	for _, g := range defaultServerGroups {
		g := g
		if tp, ok := talkPowerOverrides[g.ID]; ok {
			g.TalkPower = tp
		}
		r.groups[g.ID] = &g
	}
	return r
}

// Groups returns all server groups, highest rank first.
func (r *Registry) Groups() []ServerGroup {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]ServerGroup, 0, len(r.groups))
	for _, g := range r.groups {
		out = append(out, *g)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rank > out[j].rank })
	return out
}

// SetTalkPower changes a group's talk power. It returns false for unknown groups.
func (r *Registry) SetTalkPower(groupID string, tp int) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	g, ok := r.groups[groupID]
	if !ok {
		return false
	}
	g.TalkPower = tp
	return true
}

func (r *Registry) group(id string) ServerGroup {
	r.mu.RLock()
	defer r.mu.RUnlock()
	if g, ok := r.groups[id]; ok {
		return *g
	}
	return *r.groups[Guest]
}

// Subject describes the actor whose rights are evaluated.
type Subject struct {
	ServerGroup string
	// ChannelGroups maps channel id → channel group for the channels where the
	// subject has a non-default channel group.
	ChannelGroups map[int64]string
}

// ServerPermissions returns the server-wide permissions of a server group, sorted.
func (r *Registry) ServerPermissions(serverGroup string) []string {
	g := r.group(serverGroup)
	out := append([]string(nil), g.permissions...)
	sort.Strings(out)
	return out
}

// Has reports whether s holds permission perm server-wide.
func (r *Registry) Has(s Subject, perm string) bool {
	for _, p := range r.group(s.ServerGroup).permissions {
		if p == perm {
			return true
		}
	}
	return false
}

// HasInChannel reports whether s holds perm for channel channelID, either
// server-wide or via a channel group on that channel or one of its ancestors
// (ancestors: nearest first).
func (r *Registry) HasInChannel(s Subject, perm string, channelID int64, ancestors []int64) bool {
	if r.Has(s, perm) {
		return true
	}
	check := append([]int64{channelID}, ancestors...)
	for _, id := range check {
		cg, ok := channelGroups[s.ChannelGroups[id]]
		if !ok {
			continue
		}
		for _, p := range cg.permissions {
			if p == perm {
				return true
			}
		}
	}
	return false
}

// TalkPower returns max(server group talk power, channel group talk power).
func (r *Registry) TalkPower(serverGroup, channelGroup string) int {
	tp := r.group(serverGroup).TalkPower
	if cg, ok := channelGroups[channelGroup]; ok && cg.TalkPower > tp {
		tp = cg.TalkPower
	}
	return tp
}

// CanTalk reports whether talkPower is enough for a channel needing needed.
func CanTalk(talkPower, needed int) bool { return talkPower >= needed }

// CanActOn reports whether an actor in actorGroup may moderate (kick, ban,
// move, change group of) a target in targetGroup: nobody can act on a
// strictly higher group. Moderators also can't act on admins (implied).
func (r *Registry) CanActOn(actorGroup, targetGroup string) bool {
	return r.group(actorGroup).rank >= r.group(targetGroup).rank
}

// CanAssign reports whether actorGroup may give group target to someone:
// you can't grant a group above your own.
func (r *Registry) CanAssign(actorGroup, target string) bool {
	return IsServerGroup(target) && r.group(actorGroup).rank >= r.group(target).rank
}
