package store

import (
	"database/sql"
	"errors"
)

// Identity is a known client identity.
type Identity struct {
	UID          string `json:"uid"`
	LastNickname string `json:"last_nickname"`
	ServerGroup  string `json:"-"`
}

// GetIdentity returns a known identity (ErrNotFound if it never connected).
func (s *Store) GetIdentity(uid string) (Identity, error) {
	var id Identity
	err := s.db.QueryRow(`SELECT uid, last_nickname, server_group FROM identities WHERE uid=?`, uid).
		Scan(&id.UID, &id.LastNickname, &id.ServerGroup)
	if errors.Is(err, sql.ErrNoRows) {
		return id, ErrNotFound
	}
	return id, err
}

// GroupMembers lists the identities in a server group (most recently seen first).
func (s *Store) GroupMembers(group string, limit int) ([]Identity, error) {
	rows, err := s.db.Query(`SELECT uid, last_nickname, server_group FROM identities
		WHERE server_group=? ORDER BY last_seen DESC LIMIT ?`, group, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Identity{}
	for rows.Next() {
		var id Identity
		if err := rows.Scan(&id.UID, &id.LastNickname, &id.ServerGroup); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// SetGroupTalkPower stores a talk power override for a server group.
func (s *Store) SetGroupTalkPower(group string, tp int) error {
	_, err := s.db.Exec(`INSERT INTO group_settings(group_id, talk_power) VALUES(?,?)
		ON CONFLICT(group_id) DO UPDATE SET talk_power=excluded.talk_power`, group, tp)
	return err
}

// SetChannelGroup assigns uid's channel group in channelID; "" or "member"
// (the default) removes the assignment.
func (s *Store) SetChannelGroup(uid string, channelID int64, group string) error {
	if group == "" || group == "member" {
		_, err := s.db.Exec(`DELETE FROM channel_group_members WHERE uid=? AND channel_id=?`, uid, channelID)
		return err
	}
	_, err := s.db.Exec(`INSERT INTO channel_group_members(uid, channel_id, channel_group) VALUES(?,?,?)
		ON CONFLICT(uid, channel_id) DO UPDATE SET channel_group=excluded.channel_group`, uid, channelID, group)
	return err
}

// ListBans returns the active bans, newest first. Expired bans are removed.
func (s *Store) ListBans() ([]Ban, error) {
	if _, err := s.db.Exec(`DELETE FROM bans WHERE expires_at != 0 AND expires_at <= ?`, now()); err != nil {
		return nil, err
	}
	rows, err := s.db.Query(`SELECT id, uid, ip, nickname, reason, created_at, expires_at, by_uid FROM bans ORDER BY id DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Ban{}
	for rows.Next() {
		var b Ban
		if err := rows.Scan(&b.ID, &b.UID, &b.IP, &b.Nickname, &b.Reason, &b.CreatedAt, &b.ExpiresAt, &b.ByUID); err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// RemoveBan deletes a ban (ErrNotFound if unknown).
func (s *Store) RemoveBan(id int64) error {
	res, err := s.db.Exec(`DELETE FROM bans WHERE id=?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}
