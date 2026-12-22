package store

import (
	"database/sql"
	"errors"

	"squadvoice/server/internal/chat"
)

// InsertMessage stores a chat message and returns it with id and timestamp.
func (s *Store) InsertMessage(channelID int64, authorUID, authorNickname, text string) (chat.Message, error) {
	m := chat.Message{ChannelID: channelID, AuthorUID: authorUID, AuthorNickname: authorNickname, Text: text, TS: now()}
	res, err := s.db.Exec(`INSERT INTO messages(channel_id, author_uid, author_nickname, text, ts) VALUES (?,?,?,?,?)`,
		m.ChannelID, m.AuthorUID, m.AuthorNickname, m.Text, m.TS)
	if err != nil {
		return chat.Message{}, err
	}
	m.ID, err = res.LastInsertId()
	return m, err
}

// History returns up to limit messages of a channel older than beforeID
// (0 = newest), oldest first, and whether older ones exist.
func (s *Store) History(channelID, beforeID int64, limit int) ([]chat.Message, bool, error) {
	if beforeID <= 0 {
		beforeID = 1<<63 - 1
	}
	rows, err := s.db.Query(`SELECT id, channel_id, author_uid, author_nickname, text, ts FROM messages
		WHERE channel_id=? AND id<? ORDER BY id DESC LIMIT ?`, channelID, beforeID, limit+1)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	var out []chat.Message
	for rows.Next() {
		var m chat.Message
		if err := rows.Scan(&m.ID, &m.ChannelID, &m.AuthorUID, &m.AuthorNickname, &m.Text, &m.TS); err != nil {
			return nil, false, err
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	hasMore := len(out) > limit
	if hasMore {
		out = out[:limit]
	}
	for i, j := 0, len(out)-1; i < j; i, j = i+1, j-1 {
		out[i], out[j] = out[j], out[i]
	}
	if out == nil {
		out = []chat.Message{}
	}
	return out, hasMore, nil
}

// ErrNotFound is returned for unknown records.
var ErrNotFound = errors.New("not found")

// GetMessage returns one message.
func (s *Store) GetMessage(id int64) (chat.Message, error) {
	var m chat.Message
	err := s.db.QueryRow(`SELECT id, channel_id, author_uid, author_nickname, text, ts FROM messages WHERE id=?`, id).
		Scan(&m.ID, &m.ChannelID, &m.AuthorUID, &m.AuthorNickname, &m.Text, &m.TS)
	if errors.Is(err, sql.ErrNoRows) {
		return m, ErrNotFound
	}
	return m, err
}

// DeleteMessage deletes one message.
func (s *Store) DeleteMessage(id int64) error {
	_, err := s.db.Exec(`DELETE FROM messages WHERE id=?`, id)
	return err
}
