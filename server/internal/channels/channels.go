// Package channels implements the channel tree (CRUD, ordering) and client
// presence (which client is in which channel).
package channels

import (
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"
)

const (
	MaxDepth          = 8
	MaxNameLen        = 40
	MaxTopicLen       = 255
	MaxDescriptionLen = 4000
	DefaultBitrate    = 64000
	MinBitrate        = 6000
	MaxBitrate        = 128000
)

var (
	ErrNotFound = errors.New("channel not found")
)

// InvalidError describes a rejected change (maps to protocol error bad_request).
type InvalidError struct{ Msg string }

func (e *InvalidError) Error() string { return e.Msg }

func invalid(format string, a ...any) error { return &InvalidError{Msg: fmt.Sprintf(format, a...)} }

// Channel is a channel as stored on the server.
type Channel struct {
	ID              int64
	ParentID        int64
	Order           int
	Name            string
	Topic           string
	Description     string
	PasswordHash    string
	MaxClients      int
	NeededTalkPower int
	IsDefault       bool
	CodecBitrate    int
}

// Info is the protocol representation of a channel (docs/protocol.md §4.1).
type Info struct {
	ID              int64  `json:"id"`
	ParentID        int64  `json:"parent_id"`
	Order           int    `json:"order"`
	Name            string `json:"name"`
	Topic           string `json:"topic"`
	Description     string `json:"description"`
	HasPassword     bool   `json:"has_password"`
	MaxClients      int    `json:"max_clients"`
	NeededTalkPower int    `json:"needed_talk_power"`
	IsDefault       bool   `json:"is_default"`
	CodecBitrate    int    `json:"codec_bitrate"`
}

// Info converts c to its protocol form.
func (c Channel) Info() Info {
	return Info{
		ID: c.ID, ParentID: c.ParentID, Order: c.Order, Name: c.Name, Topic: c.Topic,
		Description: c.Description, HasPassword: c.PasswordHash != "", MaxClients: c.MaxClients,
		NeededTalkPower: c.NeededTalkPower, IsDefault: c.IsDefault, CodecBitrate: c.CodecBitrate,
	}
}

// Persister stores channels. Implemented by store.Store.
type Persister interface {
	LoadChannels() ([]Channel, error)
	InsertChannel(c Channel) (int64, error)
	UpdateChannel(c Channel) error
	UpdateChannelOrders(parentID int64, ids []int64) error
	DeleteChannels(ids []int64) error
}

// Reorder describes the new sibling order under a parent (event channel.reordered).
type Reorder struct {
	ParentID int64   `json:"parent_id"`
	Order    []int64 `json:"order"`
}

// Tree is the in-memory channel tree, written through to a Persister.
type Tree struct {
	mu       sync.RWMutex
	p        Persister
	channels map[int64]*Channel
}

// DefaultChannels are created when the database has no channels.
var DefaultChannels = []string{"Lobby", "Gaming", "Chill", "AFK"}

// NewTree loads the tree from p. When empty, DefaultChannels are created
// (the first one is the default channel). It also repairs a missing default
// channel and non-contiguous sibling orders.
func NewTree(p Persister) (*Tree, error) {
	t := &Tree{p: p, channels: map[int64]*Channel{}}
	list, err := p.LoadChannels()
	if err != nil {
		return nil, err
	}
	for i := range list {
		c := list[i]
		t.channels[c.ID] = &c
	}
	if len(t.channels) == 0 {
		for i, name := range DefaultChannels {
			c := Channel{Name: name, Order: i, IsDefault: i == 0, CodecBitrate: DefaultBitrate}
			id, err := p.InsertChannel(c)
			if err != nil {
				return nil, err
			}
			c.ID = id
			t.channels[id] = &c
		}
	}
	// Repair: orphaned channels go to the root.
	for _, c := range t.channels {
		if c.ParentID != 0 && t.channels[c.ParentID] == nil {
			c.ParentID = 0
			if err := p.UpdateChannel(*c); err != nil {
				return nil, err
			}
		}
	}
	// Repair: exactly one default channel.
	var def *Channel
	for _, c := range t.sortedLocked() {
		if c.IsDefault {
			if def == nil {
				def = c
				continue
			}
			c.IsDefault = false
			if err := p.UpdateChannel(*c); err != nil {
				return nil, err
			}
		}
	}
	if def == nil {
		first := t.childrenLocked(0)[0]
		first.IsDefault = true
		first.PasswordHash = ""
		if err := p.UpdateChannel(*first); err != nil {
			return nil, err
		}
	}
	// Repair: contiguous orders.
	parents := map[int64]bool{0: true}
	for _, c := range t.channels {
		parents[c.ID] = true
	}
	for pid := range parents {
		if _, err := t.normalizeLocked(pid); err != nil {
			return nil, err
		}
	}
	return t, nil
}

// childrenLocked returns the children of parentID sorted by order (then id).
func (t *Tree) childrenLocked(parentID int64) []*Channel {
	var out []*Channel
	for _, c := range t.channels {
		if c.ParentID == parentID {
			out = append(out, c)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Order != out[j].Order {
			return out[i].Order < out[j].Order
		}
		return out[i].ID < out[j].ID
	})
	return out
}

// sortedLocked returns all channels in depth-first display order.
func (t *Tree) sortedLocked() []*Channel {
	var out []*Channel
	var walk func(int64)
	walk = func(pid int64) {
		for _, c := range t.childrenLocked(pid) {
			out = append(out, c)
			walk(c.ID)
		}
	}
	walk(0)
	return out
}

// normalizeLocked rewrites orders under parentID to 0..n-1 if needed.
func (t *Tree) normalizeLocked(parentID int64) (bool, error) {
	kids := t.childrenLocked(parentID)
	changed := false
	ids := make([]int64, len(kids))
	for i, c := range kids {
		ids[i] = c.ID
		if c.Order != i {
			changed = true
		}
	}
	if !changed {
		return false, nil
	}
	if err := t.p.UpdateChannelOrders(parentID, ids); err != nil {
		return false, err
	}
	for i, c := range kids {
		c.Order = i
	}
	return true, nil
}

func (t *Tree) reorderLocked(parentID int64) Reorder {
	kids := t.childrenLocked(parentID)
	r := Reorder{ParentID: parentID, Order: make([]int64, len(kids))}
	for i, c := range kids {
		r.Order[i] = c.ID
	}
	return r
}

// All returns copies of all channels in display order.
func (t *Tree) All() []Channel {
	t.mu.RLock()
	defer t.mu.RUnlock()
	list := t.sortedLocked()
	out := make([]Channel, len(list))
	for i, c := range list {
		out[i] = *c
	}
	return out
}

// Get returns a copy of the channel with the given id.
func (t *Tree) Get(id int64) (Channel, bool) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	c, ok := t.channels[id]
	if !ok {
		return Channel{}, false
	}
	return *c, true
}

// Default returns the default channel.
func (t *Tree) Default() Channel {
	t.mu.RLock()
	defer t.mu.RUnlock()
	for _, c := range t.channels {
		if c.IsDefault {
			return *c
		}
	}
	panic("channels: no default channel") // NewTree guarantees one
}

// Ancestors returns the ids of id's ancestors, nearest first (not including id).
func (t *Tree) Ancestors(id int64) []int64 {
	t.mu.RLock()
	defer t.mu.RUnlock()
	var out []int64
	c := t.channels[id]
	for c != nil && c.ParentID != 0 {
		out = append(out, c.ParentID)
		c = t.channels[c.ParentID]
	}
	return out
}

func (t *Tree) depthLocked(id int64) int {
	d := 0
	for c := t.channels[id]; c != nil; c = t.channels[c.ParentID] {
		d++
	}
	return d
}

// subtreeHeightLocked returns the number of levels in id's subtree (1 for a leaf).
func (t *Tree) subtreeHeightLocked(id int64) int {
	h := 0
	for _, c := range t.childrenLocked(id) {
		if ch := t.subtreeHeightLocked(c.ID); ch > h {
			h = ch
		}
	}
	return h + 1
}

func (t *Tree) isDescendantLocked(id, ancestor int64) bool {
	for c := t.channels[id]; c != nil; c = t.channels[c.ParentID] {
		if c.ID == ancestor {
			return true
		}
	}
	return false
}

// ValidateName trims and checks a channel name.
func ValidateName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > MaxNameLen {
		return "", invalid("channel name must be 1-%d characters", MaxNameLen)
	}
	for _, r := range name {
		if unicode.IsControl(r) {
			return "", invalid("channel name contains control characters")
		}
	}
	return name, nil
}

func (t *Tree) checkUniqueLocked(parentID int64, name string, exceptID int64) error {
	for _, c := range t.childrenLocked(parentID) {
		if c.ID != exceptID && strings.EqualFold(c.Name, name) {
			return invalid("a sibling channel named %q already exists", name)
		}
	}
	return nil
}

// positionAfterLocked returns the insert index among parentID's children
// (excluding skipID) for "place after afterID" (0 = first).
func (t *Tree) positionAfterLocked(parentID, afterID, skipID int64) ([]*Channel, int, error) {
	var kids []*Channel
	for _, c := range t.childrenLocked(parentID) {
		if c.ID != skipID {
			kids = append(kids, c)
		}
	}
	if afterID == 0 {
		return kids, 0, nil
	}
	for i, c := range kids {
		if c.ID == afterID {
			return kids, i + 1, nil
		}
	}
	return nil, 0, invalid("after_id %d is not a sibling under parent %d", afterID, parentID)
}

// Props holds optional channel properties for Create/Update. Nil = unchanged/default.
type Props struct {
	Name            *string
	Topic           *string
	Description     *string
	Password        *string // "" removes the password
	MaxClients      *int
	NeededTalkPower *int
	CodecBitrate    *int
	IsDefault       *bool
}

func applyProps(c *Channel, p Props) error {
	if p.Name != nil {
		n, err := ValidateName(*p.Name)
		if err != nil {
			return err
		}
		c.Name = n
	}
	if p.Topic != nil {
		if utf8.RuneCountInString(*p.Topic) > MaxTopicLen {
			return invalid("topic too long (max %d)", MaxTopicLen)
		}
		c.Topic = strings.TrimSpace(*p.Topic)
	}
	if p.Description != nil {
		if utf8.RuneCountInString(*p.Description) > MaxDescriptionLen {
			return invalid("description too long (max %d)", MaxDescriptionLen)
		}
		c.Description = *p.Description
	}
	if p.MaxClients != nil {
		if *p.MaxClients < 0 {
			return invalid("max_clients must be >= 0")
		}
		c.MaxClients = *p.MaxClients
	}
	if p.NeededTalkPower != nil {
		if *p.NeededTalkPower < 0 || *p.NeededTalkPower > 1000 {
			return invalid("needed_talk_power must be 0-1000")
		}
		c.NeededTalkPower = *p.NeededTalkPower
	}
	if p.CodecBitrate != nil {
		if *p.CodecBitrate < MinBitrate || *p.CodecBitrate > MaxBitrate {
			return invalid("codec_bitrate must be %d-%d", MinBitrate, MaxBitrate)
		}
		c.CodecBitrate = *p.CodecBitrate
	}
	if p.Password != nil {
		if *p.Password == "" {
			c.PasswordHash = ""
		} else {
			if len(*p.Password) > 72 {
				return invalid("password too long (max 72 bytes)")
			}
			h, err := bcrypt.GenerateFromPassword([]byte(*p.Password), bcrypt.DefaultCost)
			if err != nil {
				return err
			}
			c.PasswordHash = string(h)
		}
	}
	return nil
}

// Create adds a channel under parentID after sibling afterID (0 = first).
func (t *Tree) Create(parentID, afterID int64, p Props) (Channel, Reorder, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if parentID != 0 && t.channels[parentID] == nil {
		return Channel{}, Reorder{}, ErrNotFound
	}
	if p.Name == nil {
		return Channel{}, Reorder{}, invalid("name is required")
	}
	if t.depthLocked(parentID)+1 > MaxDepth {
		return Channel{}, Reorder{}, invalid("maximum channel depth is %d", MaxDepth)
	}
	c := Channel{ParentID: parentID, CodecBitrate: DefaultBitrate}
	p.IsDefault = nil // a new channel never starts as default
	if err := applyProps(&c, p); err != nil {
		return Channel{}, Reorder{}, err
	}
	if err := t.checkUniqueLocked(parentID, c.Name, 0); err != nil {
		return Channel{}, Reorder{}, err
	}
	kids, pos, err := t.positionAfterLocked(parentID, afterID, 0)
	if err != nil {
		return Channel{}, Reorder{}, err
	}
	c.Order = pos
	id, err := t.p.InsertChannel(c)
	if err != nil {
		return Channel{}, Reorder{}, err
	}
	c.ID = id
	t.channels[id] = &c
	if err := t.writeOrderLocked(parentID, insertAt(kids, pos, &c)); err != nil {
		return Channel{}, Reorder{}, err
	}
	return c, t.reorderLocked(parentID), nil
}

func insertAt(list []*Channel, pos int, c *Channel) []*Channel {
	out := make([]*Channel, 0, len(list)+1)
	out = append(out, list[:pos]...)
	out = append(out, c)
	return append(out, list[pos:]...)
}

func (t *Tree) writeOrderLocked(parentID int64, list []*Channel) error {
	ids := make([]int64, len(list))
	for i, c := range list {
		ids[i] = c.ID
	}
	if err := t.p.UpdateChannelOrders(parentID, ids); err != nil {
		return err
	}
	for i, c := range list {
		c.ParentID = parentID
		c.Order = i
	}
	return nil
}

// Update changes channel properties. Setting IsDefault=true moves the default flag here.
// It returns the updated channel and, if the default moved, the previous default channel.
func (t *Tree) Update(id int64, p Props) (updated Channel, oldDefault *Channel, err error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	cur := t.channels[id]
	if cur == nil {
		return Channel{}, nil, ErrNotFound
	}
	c := *cur
	if err := applyProps(&c, p); err != nil {
		return Channel{}, nil, err
	}
	if p.Name != nil {
		if err := t.checkUniqueLocked(c.ParentID, c.Name, c.ID); err != nil {
			return Channel{}, nil, err
		}
	}
	if p.IsDefault != nil {
		if !*p.IsDefault && cur.IsDefault {
			return Channel{}, nil, invalid("set another channel as default instead")
		}
		c.IsDefault = *p.IsDefault
	}
	if c.IsDefault && c.PasswordHash != "" {
		return Channel{}, nil, invalid("the default channel cannot have a password")
	}
	if c.IsDefault && !cur.IsDefault {
		for _, o := range t.channels {
			if o.IsDefault {
				prev := *o
				prev.IsDefault = false
				if err := t.p.UpdateChannel(prev); err != nil {
					return Channel{}, nil, err
				}
				*o = prev
				oldDefault = &prev
			}
		}
	}
	if err := t.p.UpdateChannel(c); err != nil {
		return Channel{}, nil, err
	}
	*cur = c
	return c, oldDefault, nil
}

// Move re-parents channel id under newParent after sibling afterID (0 = first).
// It returns the updated channel and the reorders of the affected parents.
func (t *Tree) Move(id, newParent, afterID int64) (Channel, []Reorder, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	c := t.channels[id]
	if c == nil || (newParent != 0 && t.channels[newParent] == nil) {
		return Channel{}, nil, ErrNotFound
	}
	if afterID == id {
		return Channel{}, nil, invalid("cannot place a channel after itself")
	}
	if newParent != 0 && t.isDescendantLocked(newParent, id) {
		return Channel{}, nil, invalid("cannot move a channel into itself or its subchannels")
	}
	if t.depthLocked(newParent)+t.subtreeHeightLocked(id) > MaxDepth {
		return Channel{}, nil, invalid("maximum channel depth is %d", MaxDepth)
	}
	if newParent != c.ParentID {
		if err := t.checkUniqueLocked(newParent, c.Name, c.ID); err != nil {
			return Channel{}, nil, err
		}
	}
	kids, pos, err := t.positionAfterLocked(newParent, afterID, id)
	if err != nil {
		return Channel{}, nil, err
	}
	oldParent := c.ParentID
	if err := t.writeOrderLocked(newParent, insertAt(kids, pos, c)); err != nil {
		return Channel{}, nil, err
	}
	reorders := []Reorder{t.reorderLocked(newParent)}
	if oldParent != newParent {
		if _, err := t.normalizeLocked(oldParent); err != nil {
			return Channel{}, nil, err
		}
		reorders = append([]Reorder{t.reorderLocked(oldParent)}, reorders...)
	}
	return *c, reorders, nil
}

// Delete removes channel id and its subtree. It returns the deleted ids
// (children before parents) and the new order of the parent's children.
// The default channel, or a subtree containing it, cannot be deleted.
func (t *Tree) Delete(id int64) ([]int64, Reorder, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	c := t.channels[id]
	if c == nil {
		return nil, Reorder{}, ErrNotFound
	}
	var ids []int64
	var walk func(int64)
	walk = func(cid int64) {
		for _, k := range t.childrenLocked(cid) {
			walk(k.ID)
		}
		ids = append(ids, cid)
	}
	walk(id)
	for _, d := range ids {
		if t.channels[d].IsDefault {
			return nil, Reorder{}, invalid("the default channel cannot be deleted")
		}
	}
	if err := t.p.DeleteChannels(ids); err != nil {
		return nil, Reorder{}, err
	}
	for _, d := range ids {
		delete(t.channels, d)
	}
	if _, err := t.normalizeLocked(c.ParentID); err != nil {
		return nil, Reorder{}, err
	}
	return ids, t.reorderLocked(c.ParentID), nil
}

// CheckPassword reports whether password unlocks c (always true without a password).
func CheckPassword(c Channel, password string) bool {
	if c.PasswordHash == "" {
		return true
	}
	return bcrypt.CompareHashAndPassword([]byte(c.PasswordHash), []byte(password)) == nil
}
