package channels

import (
	"sort"
	"sync"
)

// Presence tracks which client is in which channel.
type Presence struct {
	mu        sync.RWMutex
	byClient  map[int]int64
	byChannel map[int64]map[int]struct{}
}

// NewPresence returns an empty presence table.
func NewPresence() *Presence {
	return &Presence{byClient: map[int]int64{}, byChannel: map[int64]map[int]struct{}{}}
}

// Set places clientID in channelID and returns the previous channel (0 if none).
func (p *Presence) Set(clientID int, channelID int64) (prev int64) {
	p.mu.Lock()
	defer p.mu.Unlock()
	prev = p.byClient[clientID]
	if prev == channelID {
		return prev
	}
	if prev != 0 {
		delete(p.byChannel[prev], clientID)
		if len(p.byChannel[prev]) == 0 {
			delete(p.byChannel, prev)
		}
	}
	p.byClient[clientID] = channelID
	m := p.byChannel[channelID]
	if m == nil {
		m = map[int]struct{}{}
		p.byChannel[channelID] = m
	}
	m[clientID] = struct{}{}
	return prev
}

// Remove removes clientID and returns the channel it was in (0 if none).
func (p *Presence) Remove(clientID int) int64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	ch, ok := p.byClient[clientID]
	if !ok {
		return 0
	}
	delete(p.byClient, clientID)
	delete(p.byChannel[ch], clientID)
	if len(p.byChannel[ch]) == 0 {
		delete(p.byChannel, ch)
	}
	return ch
}

// ChannelOf returns the channel of clientID (0 if unknown).
func (p *Presence) ChannelOf(clientID int) int64 {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return p.byClient[clientID]
}

// Members returns the client ids in channelID, sorted.
func (p *Presence) Members(channelID int64) []int {
	p.mu.RLock()
	defer p.mu.RUnlock()
	out := make([]int, 0, len(p.byChannel[channelID]))
	for id := range p.byChannel[channelID] {
		out = append(out, id)
	}
	sort.Ints(out)
	return out
}

// Count returns the number of clients in channelID.
func (p *Presence) Count(channelID int64) int {
	p.mu.RLock()
	defer p.mu.RUnlock()
	return len(p.byChannel[channelID])
}
