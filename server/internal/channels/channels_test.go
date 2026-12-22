package channels

import (
	"errors"
	"reflect"
	"testing"
)

// memPersister is an in-memory Persister for tests.
type memPersister struct {
	next int64
	rows map[int64]Channel
}

func newMem() *memPersister { return &memPersister{rows: map[int64]Channel{}} }

func (m *memPersister) LoadChannels() ([]Channel, error) {
	var out []Channel
	for _, c := range m.rows {
		out = append(out, c)
	}
	return out, nil
}
func (m *memPersister) InsertChannel(c Channel) (int64, error) {
	m.next++
	c.ID = m.next
	m.rows[c.ID] = c
	return c.ID, nil
}
func (m *memPersister) UpdateChannel(c Channel) error { m.rows[c.ID] = c; return nil }
func (m *memPersister) UpdateChannelOrders(parentID int64, ids []int64) error {
	for i, id := range ids {
		c := m.rows[id]
		c.ParentID, c.Order = parentID, i
		m.rows[id] = c
	}
	return nil
}
func (m *memPersister) DeleteChannels(ids []int64) error {
	for _, id := range ids {
		delete(m.rows, id)
	}
	return nil
}

func ptr[T any](v T) *T { return &v }

func names(t *Tree, parent int64) []string {
	t.mu.RLock()
	defer t.mu.RUnlock()
	var out []string
	for _, c := range t.childrenLocked(parent) {
		out = append(out, c.Name)
	}
	return out
}

func mustCreate(t *testing.T, tr *Tree, parent, after int64, name string) Channel {
	t.Helper()
	c, _, err := tr.Create(parent, after, Props{Name: ptr(name)})
	if err != nil {
		t.Fatalf("create %q: %v", name, err)
	}
	return c
}

func isInvalid(err error) bool {
	var ie *InvalidError
	return errors.As(err, &ie)
}

func TestNewTreeSeedsDefaults(t *testing.T) {
	tr, err := NewTree(newMem())
	if err != nil {
		t.Fatal(err)
	}
	if got := names(tr, 0); !reflect.DeepEqual(got, DefaultChannels) {
		t.Fatalf("seeded %v, want %v", got, DefaultChannels)
	}
	if d := tr.Default(); d.Name != "Lobby" {
		t.Fatalf("default = %q", d.Name)
	}
}

func TestNewTreeRepairsState(t *testing.T) {
	m := newMem()
	m.rows[1] = Channel{ID: 1, Name: "A", Order: 5}
	m.rows[2] = Channel{ID: 2, Name: "B", Order: 9, IsDefault: true}
	m.rows[3] = Channel{ID: 3, Name: "C", Order: 1, IsDefault: true}
	m.rows[4] = Channel{ID: 4, Name: "Orphan", ParentID: 99}
	m.next = 4
	tr, err := NewTree(m)
	if err != nil {
		t.Fatal(err)
	}
	defaults := 0
	for _, c := range tr.All() {
		if c.IsDefault {
			defaults++
		}
	}
	if defaults != 1 {
		t.Fatalf("got %d default channels", defaults)
	}
	if got := names(tr, 0); !reflect.DeepEqual(got, []string{"Orphan", "C", "A", "B"}) {
		t.Fatalf("order %v", got)
	}
	for i, c := range tr.All() {
		if c.ParentID == 0 && c.Order != i {
			t.Fatalf("orders not contiguous: %+v", tr.All())
		}
	}
}

func TestCreateOrdering(t *testing.T) {
	tr, _ := NewTree(newMem())
	lobby := tr.Default()
	first := mustCreate(t, tr, 0, 0, "First")
	afterLobby, re, err := tr.Create(0, lobby.ID, Props{Name: ptr("AfterLobby")})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"First", "Lobby", "AfterLobby", "Gaming", "Chill", "AFK"}
	if got := names(tr, 0); !reflect.DeepEqual(got, want) {
		t.Fatalf("order %v, want %v", got, want)
	}
	if re.ParentID != 0 || len(re.Order) != 6 || re.Order[0] != first.ID || re.Order[2] != afterLobby.ID {
		t.Fatalf("reorder %+v", re)
	}
	if _, _, err := tr.Create(0, 12345, Props{Name: ptr("X")}); !isInvalid(err) {
		t.Fatalf("bad after_id: %v", err)
	}
	if _, _, err := tr.Create(999, 0, Props{Name: ptr("X")}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("bad parent: %v", err)
	}
}

func TestCreateValidation(t *testing.T) {
	tr, _ := NewTree(newMem())
	cases := []Props{
		{},
		{Name: ptr("  ")},
		{Name: ptr("lobby")}, // duplicate, case-insensitive
		{Name: ptr("this name is definitely longer than forty characters")},
		{Name: ptr("bad\nname")},
		{Name: ptr("ok"), CodecBitrate: ptr(1)},
		{Name: ptr("ok"), MaxClients: ptr(-1)},
	}
	for i, p := range cases {
		if _, _, err := tr.Create(0, 0, p); !isInvalid(err) {
			t.Errorf("case %d: expected invalid, got %v", i, err)
		}
	}
	// Same name under a different parent is fine.
	if _, _, err := tr.Create(tr.Default().ID, 0, Props{Name: ptr("Lobby")}); err != nil {
		t.Errorf("same name in subchannel: %v", err)
	}
}

func TestMaxDepth(t *testing.T) {
	tr, _ := NewTree(newMem())
	parent := int64(0)
	for i := 0; i < MaxDepth; i++ {
		parent = mustCreate(t, tr, parent, 0, "level").ID
	}
	if _, _, err := tr.Create(parent, 0, Props{Name: ptr("too deep")}); !isInvalid(err) {
		t.Fatalf("expected depth error, got %v", err)
	}
}

func TestMove(t *testing.T) {
	tr, _ := NewTree(newMem())
	all := map[string]int64{}
	for _, c := range tr.All() {
		all[c.Name] = c.ID
	}
	sub := mustCreate(t, tr, all["Gaming"], 0, "CS2")
	subsub := mustCreate(t, tr, sub.ID, 0, "Team A")

	// Move AFK first in root.
	if _, re, err := tr.Move(all["AFK"], 0, 0); err != nil || len(re) != 1 {
		t.Fatalf("move: %v %+v", err, re)
	}
	if got := names(tr, 0); !reflect.DeepEqual(got, []string{"AFK", "Lobby", "Gaming", "Chill"}) {
		t.Fatalf("after move: %v", got)
	}
	// Re-parent Chill under Gaming after CS2.
	moved, re, err := tr.Move(all["Chill"], all["Gaming"], sub.ID)
	if err != nil {
		t.Fatal(err)
	}
	if moved.ParentID != all["Gaming"] || len(re) != 2 {
		t.Fatalf("moved %+v reorders %+v", moved, re)
	}
	if got := names(tr, all["Gaming"]); !reflect.DeepEqual(got, []string{"CS2", "Chill"}) {
		t.Fatalf("gaming children %v", got)
	}
	if got := names(tr, 0); !reflect.DeepEqual(got, []string{"AFK", "Lobby", "Gaming"}) {
		t.Fatalf("root after reparent %v", got)
	}
	// Cycles are rejected.
	if _, _, err := tr.Move(all["Gaming"], subsub.ID, 0); !isInvalid(err) {
		t.Fatalf("cycle: %v", err)
	}
	if _, _, err := tr.Move(all["Gaming"], all["Gaming"], 0); !isInvalid(err) {
		t.Fatalf("self parent: %v", err)
	}
	// Name clash in new parent.
	clash := mustCreate(t, tr, 0, 0, "CS2")
	if _, _, err := tr.Move(clash.ID, all["Gaming"], 0); !isInvalid(err) {
		t.Fatalf("name clash: %v", err)
	}
	if got := tr.Ancestors(subsub.ID); !reflect.DeepEqual(got, []int64{sub.ID, all["Gaming"]}) {
		t.Fatalf("ancestors %v", got)
	}
}

func TestMoveDepthIncludesSubtree(t *testing.T) {
	tr, _ := NewTree(newMem())
	// chain of 5 under root
	parent := int64(0)
	var top int64
	for i := 0; i < 5; i++ {
		c := mustCreate(t, tr, parent, 0, "a")
		if i == 0 {
			top = c.ID
		}
		parent = c.ID
	}
	// another chain of 4
	p2 := int64(0)
	for i := 0; i < 4; i++ {
		p2 = mustCreate(t, tr, p2, 0, "b").ID
	}
	// moving the 5-chain under the 4-chain bottom → depth 9
	if _, _, err := tr.Move(top, p2, 0); !isInvalid(err) {
		t.Fatalf("expected depth error, got %v", err)
	}
}

func TestDelete(t *testing.T) {
	m := newMem()
	tr, _ := NewTree(m)
	var gaming int64
	for _, c := range tr.All() {
		if c.Name == "Gaming" {
			gaming = c.ID
		}
	}
	a := mustCreate(t, tr, gaming, 0, "A")
	b := mustCreate(t, tr, a.ID, 0, "B")
	ids, re, err := tr.Delete(gaming)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ids, []int64{b.ID, a.ID, gaming}) {
		t.Fatalf("deleted %v", ids)
	}
	if !reflect.DeepEqual(names(tr, 0), []string{"Lobby", "Chill", "AFK"}) || len(re.Order) != 3 {
		t.Fatalf("after delete %v %+v", names(tr, 0), re)
	}
	if len(m.rows) != 3 {
		t.Fatalf("persisted rows %d", len(m.rows))
	}
	if _, _, err := tr.Delete(tr.Default().ID); !isInvalid(err) {
		t.Fatalf("delete default: %v", err)
	}
	// A subtree containing the default cannot be deleted either.
	sub := mustCreate(t, tr, 0, 0, "Parent")
	if _, _, err := tr.Move(tr.Default().ID, sub.ID, 0); err != nil {
		t.Fatal(err)
	}
	if _, _, err := tr.Delete(sub.ID); !isInvalid(err) {
		t.Fatalf("delete parent of default: %v", err)
	}
}

func TestUpdateDefaultAndPassword(t *testing.T) {
	tr, _ := NewTree(newMem())
	lobby := tr.Default()
	if _, _, err := tr.Update(lobby.ID, Props{Password: ptr("x")}); !isInvalid(err) {
		t.Fatalf("password on default: %v", err)
	}
	var gaming Channel
	for _, c := range tr.All() {
		if c.Name == "Gaming" {
			gaming = c
		}
	}
	upd, _, err := tr.Update(gaming.ID, Props{Password: ptr("secret"), Topic: ptr("  hi  ")})
	if err != nil {
		t.Fatal(err)
	}
	if !upd.Info().HasPassword || upd.Topic != "hi" {
		t.Fatalf("update %+v", upd)
	}
	if !CheckPassword(upd, "secret") || CheckPassword(upd, "wrong") || CheckPassword(upd, "") {
		t.Fatal("password check")
	}
	if !CheckPassword(lobby, "") {
		t.Fatal("no-password channel should accept anything")
	}
	// Can't make a password channel the default.
	if _, _, err := tr.Update(gaming.ID, Props{IsDefault: ptr(true)}); !isInvalid(err) {
		t.Fatalf("default with password: %v", err)
	}
	upd, _, _ = tr.Update(gaming.ID, Props{Password: ptr("")})
	if upd.PasswordHash != "" {
		t.Fatal("password not removed")
	}
	nd, old, err := tr.Update(gaming.ID, Props{IsDefault: ptr(true)})
	if err != nil || !nd.IsDefault || old == nil || old.ID != lobby.ID {
		t.Fatalf("move default: %v %+v %+v", err, nd, old)
	}
	if tr.Default().ID != gaming.ID {
		t.Fatal("default not moved")
	}
	if _, _, err := tr.Update(gaming.ID, Props{IsDefault: ptr(false)}); !isInvalid(err) {
		t.Fatalf("unset default: %v", err)
	}
	// Rename to an existing sibling name fails; renaming to own name (case change) works.
	if _, _, err := tr.Update(gaming.ID, Props{Name: ptr("chill")}); !isInvalid(err) {
		t.Fatalf("rename clash: %v", err)
	}
	if _, _, err := tr.Update(gaming.ID, Props{Name: ptr("GAMING")}); err != nil {
		t.Fatalf("rename case: %v", err)
	}
}

func TestPresence(t *testing.T) {
	p := NewPresence()
	if prev := p.Set(1, 10); prev != 0 {
		t.Fatal(prev)
	}
	p.Set(2, 10)
	if prev := p.Set(1, 20); prev != 10 {
		t.Fatal(prev)
	}
	if !reflect.DeepEqual(p.Members(10), []int{2}) || p.Count(20) != 1 || p.ChannelOf(1) != 20 {
		t.Fatal("presence state")
	}
	if ch := p.Remove(2); ch != 10 || p.Count(10) != 0 {
		t.Fatal("remove")
	}
	if p.Remove(99) != 0 {
		t.Fatal("remove unknown")
	}
}
