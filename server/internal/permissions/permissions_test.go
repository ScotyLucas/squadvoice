package permissions

import "testing"

func TestServerGroupPermissions(t *testing.T) {
	r := NewRegistry(nil)
	cases := []struct {
		group, perm string
		want        bool
	}{
		{Admin, ServerModify, true},
		{Admin, ChannelDelete, true},
		{Moderator, ChannelCreate, true},
		{Moderator, ClientBan, true},
		{Moderator, ChannelDelete, false},
		{Moderator, GroupAssign, false},
		{Moderator, PrivilegeCreate, false},
		{Guest, ScreenShare, true},
		{Guest, ChannelCreate, false},
		{Guest, ClientKickServer, false},
		{"unknown-group", ScreenShare, true}, // unknown falls back to guest
		{"unknown-group", ChannelCreate, false},
	}
	for _, c := range cases {
		if got := r.Has(Subject{ServerGroup: c.group}, c.perm); got != c.want {
			t.Errorf("%s has %s = %v, want %v", c.group, c.perm, got, c.want)
		}
	}
}

func TestChannelGroupScopedToSubtree(t *testing.T) {
	r := NewRegistry(nil)
	s := Subject{ServerGroup: Guest, ChannelGroups: map[int64]string{10: ChannelAdmin, 30: Operator}}
	// channel 10 itself
	if !r.HasInChannel(s, ChannelModify, 10, nil) {
		t.Error("channel admin should modify own channel")
	}
	// subchannel 11 of 10
	if !r.HasInChannel(s, ClientKickChannel, 11, []int64{10}) {
		t.Error("channel admin should apply to subchannels")
	}
	// unrelated channel 20
	if r.HasInChannel(s, ChannelModify, 20, nil) {
		t.Error("channel admin must not apply to other channels")
	}
	// channel admin does not grant server-level perms
	if r.HasInChannel(s, ChannelDelete, 10, nil) {
		t.Error("channel admin must not delete channels")
	}
	// operator grants no permissions
	if r.HasInChannel(s, ChannelModify, 30, nil) {
		t.Error("operator must not modify")
	}
	// server group permission applies everywhere
	if !r.HasInChannel(Subject{ServerGroup: Moderator}, ChannelModify, 20, []int64{5}) {
		t.Error("moderator modifies anywhere")
	}
}

func TestTalkPower(t *testing.T) {
	r := NewRegistry(map[string]int{Guest: 5})
	if tp := r.TalkPower(Guest, Member); tp != 5 {
		t.Errorf("guest override tp = %d", tp)
	}
	if tp := r.TalkPower(Guest, Operator); tp != 50 {
		t.Errorf("guest+operator tp = %d", tp)
	}
	if tp := r.TalkPower(Admin, Operator); tp != 100 {
		t.Errorf("admin+operator tp = %d", tp)
	}
	if tp := r.TalkPower(Moderator, ""); tp != 75 {
		t.Errorf("moderator tp = %d", tp)
	}
	if !CanTalk(10, 0) || !CanTalk(50, 50) || CanTalk(49, 50) {
		t.Error("CanTalk")
	}
	if !r.SetTalkPower(Guest, 60) || r.TalkPower(Guest, Operator) != 60 {
		t.Error("SetTalkPower")
	}
	if r.SetTalkPower("nope", 1) {
		t.Error("SetTalkPower unknown group")
	}
}

func TestHierarchy(t *testing.T) {
	r := NewRegistry(nil)
	if r.CanActOn(Moderator, Admin) {
		t.Error("moderator must not act on admin")
	}
	if !r.CanActOn(Moderator, Moderator) || !r.CanActOn(Moderator, Guest) || !r.CanActOn(Admin, Admin) {
		t.Error("same/lower rank should be allowed")
	}
	if r.CanActOn(Guest, Moderator) {
		t.Error("guest acting on moderator")
	}
	if r.CanAssign(Moderator, Admin) || !r.CanAssign(Admin, Moderator) || r.CanAssign(Admin, "bogus") {
		t.Error("CanAssign")
	}
	gs := r.Groups()
	if len(gs) != 3 || gs[0].ID != Admin || gs[2].ID != Guest {
		t.Errorf("Groups order %+v", gs)
	}
}
