// Package store is the embedded SQLite persistence layer (pure Go, no cgo).
package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite" // registers the "sqlite" driver

	"squadvoice/server/internal/channels"
)

// Store wraps the SQLite database.
type Store struct {
	db *sql.DB
}

// Open opens (or creates) the database at path and applies migrations.
// Use ":memory:" for an in-memory database (tests).
func Open(path string) (*Store, error) {
	dsn := ":memory:"
	if path != ":memory:" {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return nil, err
		}
		dsn = "file:" + filepath.ToSlash(path)
	}
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "foreign_keys(1)")
	if path != ":memory:" {
		q.Add("_pragma", "journal_mode(WAL)")
		q.Add("_pragma", "synchronous(NORMAL)")
	}
	db, err := sql.Open("sqlite", dsn+"?"+q.Encode())
	if err != nil {
		return nil, err
	}
	// One connection: serialises writes and keeps :memory: databases shared.
	db.SetMaxOpenConns(1)
	s := &Store{db: db}
	if err := s.migrate(); err != nil {
		db.Close()
		return nil, fmt.Errorf("migrate: %w", err)
	}
	return s, nil
}

// Close closes the database.
func (s *Store) Close() error { return s.db.Close() }

var migrations = []string{
	// v1
	`
CREATE TABLE meta (
	key   TEXT PRIMARY KEY,
	value TEXT NOT NULL
);
CREATE TABLE channels (
	id                INTEGER PRIMARY KEY AUTOINCREMENT,
	parent_id         INTEGER NOT NULL DEFAULT 0,
	sort_order        INTEGER NOT NULL DEFAULT 0,
	name              TEXT    NOT NULL,
	topic             TEXT    NOT NULL DEFAULT '',
	description       TEXT    NOT NULL DEFAULT '',
	password_hash     TEXT    NOT NULL DEFAULT '',
	max_clients       INTEGER NOT NULL DEFAULT 0,
	needed_talk_power INTEGER NOT NULL DEFAULT 0,
	is_default        INTEGER NOT NULL DEFAULT 0,
	codec_bitrate     INTEGER NOT NULL DEFAULT 64000
);
CREATE TABLE identities (
	uid           TEXT PRIMARY KEY,
	public_key    TEXT NOT NULL,
	last_nickname TEXT NOT NULL,
	server_group  TEXT NOT NULL DEFAULT 'guest',
	first_seen    INTEGER NOT NULL,
	last_seen     INTEGER NOT NULL
);
CREATE TABLE channel_group_members (
	uid           TEXT    NOT NULL,
	channel_id    INTEGER NOT NULL,
	channel_group TEXT    NOT NULL,
	PRIMARY KEY (uid, channel_id)
);
CREATE TABLE group_settings (
	group_id   TEXT PRIMARY KEY,
	talk_power INTEGER NOT NULL
);
CREATE TABLE bans (
	id         INTEGER PRIMARY KEY AUTOINCREMENT,
	uid        TEXT NOT NULL DEFAULT '',
	ip         TEXT NOT NULL DEFAULT '',
	nickname   TEXT NOT NULL DEFAULT '',
	reason     TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL DEFAULT 0,
	by_uid     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX bans_uid ON bans(uid);
CREATE INDEX bans_ip  ON bans(ip);
CREATE TABLE privilege_tokens (
	token_hash   TEXT PRIMARY KEY,
	server_group TEXT    NOT NULL,
	uses_left    INTEGER NOT NULL,
	created_at   INTEGER NOT NULL
);
`,
	// v2: per-channel text chat
	`
CREATE TABLE messages (
	id              INTEGER PRIMARY KEY AUTOINCREMENT,
	channel_id      INTEGER NOT NULL,
	author_uid      TEXT    NOT NULL,
	author_nickname TEXT    NOT NULL,
	text            TEXT    NOT NULL,
	ts              INTEGER NOT NULL
);
CREATE INDEX messages_channel ON messages(channel_id, id);
`,
}

func (s *Store) migrate() error {
	var version int
	if err := s.db.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		return err
	}
	for i := version; i < len(migrations); i++ {
		tx, err := s.db.Begin()
		if err != nil {
			return err
		}
		if _, err := tx.Exec(migrations[i]); err != nil {
			tx.Rollback()
			return fmt.Errorf("migration %d: %w", i+1, err)
		}
		if _, err := tx.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, i+1)); err != nil {
			tx.Rollback()
			return err
		}
		if err := tx.Commit(); err != nil {
			return err
		}
	}
	return nil
}

func now() int64 { return time.Now().UnixMilli() }

// ---- meta ----

// GetMeta returns the value for key, or "" if unset.
func (s *Store) GetMeta(key string) (string, error) {
	var v string
	err := s.db.QueryRow(`SELECT value FROM meta WHERE key = ?`, key).Scan(&v)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return v, err
}

// SetMeta stores key=value.
func (s *Store) SetMeta(key, value string) error {
	_, err := s.db.Exec(`INSERT INTO meta(key, value) VALUES(?, ?)
		ON CONFLICT(key) DO UPDATE SET value = excluded.value`, key, value)
	return err
}

// ---- channels (implements channels.Persister) ----

var _ channels.Persister = (*Store)(nil)

// LoadChannels returns all channels.
func (s *Store) LoadChannels() ([]channels.Channel, error) {
	rows, err := s.db.Query(`SELECT id, parent_id, sort_order, name, topic, description,
		password_hash, max_clients, needed_talk_power, is_default, codec_bitrate FROM channels`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []channels.Channel
	for rows.Next() {
		var c channels.Channel
		if err := rows.Scan(&c.ID, &c.ParentID, &c.Order, &c.Name, &c.Topic, &c.Description,
			&c.PasswordHash, &c.MaxClients, &c.NeededTalkPower, &c.IsDefault, &c.CodecBitrate); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// InsertChannel inserts c (ignoring c.ID) and returns the new id.
func (s *Store) InsertChannel(c channels.Channel) (int64, error) {
	res, err := s.db.Exec(`INSERT INTO channels(parent_id, sort_order, name, topic, description,
		password_hash, max_clients, needed_talk_power, is_default, codec_bitrate)
		VALUES(?,?,?,?,?,?,?,?,?,?)`,
		c.ParentID, c.Order, c.Name, c.Topic, c.Description, c.PasswordHash,
		c.MaxClients, c.NeededTalkPower, c.IsDefault, c.CodecBitrate)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// UpdateChannel writes all fields of c.
func (s *Store) UpdateChannel(c channels.Channel) error {
	_, err := s.db.Exec(`UPDATE channels SET parent_id=?, sort_order=?, name=?, topic=?,
		description=?, password_hash=?, max_clients=?, needed_talk_power=?, is_default=?,
		codec_bitrate=? WHERE id=?`,
		c.ParentID, c.Order, c.Name, c.Topic, c.Description, c.PasswordHash,
		c.MaxClients, c.NeededTalkPower, c.IsDefault, c.CodecBitrate, c.ID)
	return err
}

// UpdateChannelOrders sets sort_order for the given channel ids (index = order).
func (s *Store) UpdateChannelOrders(parentID int64, ids []int64) error {
	return s.tx(func(tx *sql.Tx) error {
		for i, id := range ids {
			if _, err := tx.Exec(`UPDATE channels SET parent_id=?, sort_order=? WHERE id=?`, parentID, i, id); err != nil {
				return err
			}
		}
		return nil
	})
}

// DeleteChannels deletes the given channels, their channel-group assignments
// and their chat history.
func (s *Store) DeleteChannels(ids []int64) error {
	return s.tx(func(tx *sql.Tx) error {
		for _, id := range ids {
			if _, err := tx.Exec(`DELETE FROM channels WHERE id=?`, id); err != nil {
				return err
			}
			if _, err := tx.Exec(`DELETE FROM channel_group_members WHERE channel_id=?`, id); err != nil {
				return err
			}
			if _, err := tx.Exec(`DELETE FROM messages WHERE channel_id=?`, id); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Store) tx(fn func(*sql.Tx) error) error {
	tx, err := s.db.BeginTx(context.Background(), nil)
	if err != nil {
		return err
	}
	if err := fn(tx); err != nil {
		tx.Rollback()
		return err
	}
	return tx.Commit()
}

// ---- identities ----

// TouchIdentity records a login. It creates the identity with defaultGroup if
// unknown and returns the identity's stored server group.
func (s *Store) TouchIdentity(uid, publicKey, nickname, defaultGroup string) (string, error) {
	t := now()
	_, err := s.db.Exec(`INSERT INTO identities(uid, public_key, last_nickname, server_group, first_seen, last_seen)
		VALUES(?,?,?,?,?,?)
		ON CONFLICT(uid) DO UPDATE SET last_nickname=excluded.last_nickname, last_seen=excluded.last_seen`,
		uid, publicKey, nickname, defaultGroup, t, t)
	if err != nil {
		return "", err
	}
	var g string
	err = s.db.QueryRow(`SELECT server_group FROM identities WHERE uid=?`, uid).Scan(&g)
	return g, err
}

// SetServerGroup changes the server group of an identity.
func (s *Store) SetServerGroup(uid, group string) error {
	res, err := s.db.Exec(`UPDATE identities SET server_group=? WHERE uid=?`, group, uid)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return sql.ErrNoRows
	}
	return nil
}

// ChannelGroup returns the channel group of uid in channelID, or "" if none is assigned.
func (s *Store) ChannelGroup(uid string, channelID int64) (string, error) {
	var g string
	err := s.db.QueryRow(`SELECT channel_group FROM channel_group_members WHERE uid=? AND channel_id=?`,
		uid, channelID).Scan(&g)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return g, err
}

// GroupTalkPowers returns talk power overrides per server group.
func (s *Store) GroupTalkPowers() (map[string]int, error) {
	rows, err := s.db.Query(`SELECT group_id, talk_power FROM group_settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]int{}
	for rows.Next() {
		var g string
		var tp int
		if err := rows.Scan(&g, &tp); err != nil {
			return nil, err
		}
		out[g] = tp
	}
	return out, rows.Err()
}

// ---- bans ----

// Ban is a stored ban entry.
type Ban struct {
	ID        int64
	UID       string
	IP        string
	Nickname  string
	Reason    string
	CreatedAt int64
	ExpiresAt int64 // 0 = permanent
	ByUID     string
}

// AddBan stores a ban and returns its id. CreatedAt defaults to now.
func (s *Store) AddBan(b Ban) (int64, error) {
	if b.CreatedAt == 0 {
		b.CreatedAt = now()
	}
	res, err := s.db.Exec(`INSERT INTO bans(uid, ip, nickname, reason, created_at, expires_at, by_uid)
		VALUES(?,?,?,?,?,?,?)`, b.UID, b.IP, b.Nickname, b.Reason, b.CreatedAt, b.ExpiresAt, b.ByUID)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}

// FindActiveBan returns the first non-expired ban matching uid or ip, or nil.
func (s *Store) FindActiveBan(uid, ip string) (*Ban, error) {
	var b Ban
	err := s.db.QueryRow(`SELECT id, uid, ip, nickname, reason, created_at, expires_at, by_uid FROM bans
		WHERE ((uid != '' AND uid = ?) OR (ip != '' AND ip = ?))
		  AND (expires_at = 0 OR expires_at > ?)
		ORDER BY expires_at = 0 DESC, expires_at DESC LIMIT 1`, uid, ip, now()).
		Scan(&b.ID, &b.UID, &b.IP, &b.Nickname, &b.Reason, &b.CreatedAt, &b.ExpiresAt, &b.ByUID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &b, nil
}

// ---- privilege tokens ----

// CreatePrivilegeToken stores a token hash granting group with the given number of uses.
func (s *Store) CreatePrivilegeToken(tokenHash, group string, uses int) error {
	_, err := s.db.Exec(`INSERT INTO privilege_tokens(token_hash, server_group, uses_left, created_at)
		VALUES(?,?,?,?)`, tokenHash, group, uses, now())
	return err
}

// PrivilegeTokenExists reports whether a token hash is stored and has uses left.
func (s *Store) PrivilegeTokenExists(tokenHash string) (bool, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM privilege_tokens WHERE token_hash=? AND uses_left > 0`, tokenHash).Scan(&n)
	return n > 0, err
}

// ErrTokenInvalid is returned when a privilege token is unknown or used up.
var ErrTokenInvalid = errors.New("invalid privilege token")

// RedeemPrivilegeToken consumes one use of the token and assigns its group to uid.
func (s *Store) RedeemPrivilegeToken(tokenHash, uid string) (group string, err error) {
	err = s.tx(func(tx *sql.Tx) error {
		var uses int
		err := tx.QueryRow(`SELECT server_group, uses_left FROM privilege_tokens WHERE token_hash=?`, tokenHash).
			Scan(&group, &uses)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && uses <= 0) {
			return ErrTokenInvalid
		}
		if err != nil {
			return err
		}
		if uses <= 1 {
			_, err = tx.Exec(`DELETE FROM privilege_tokens WHERE token_hash=?`, tokenHash)
		} else {
			_, err = tx.Exec(`UPDATE privilege_tokens SET uses_left = uses_left - 1 WHERE token_hash=?`, tokenHash)
		}
		if err != nil {
			return err
		}
		res, err := tx.Exec(`UPDATE identities SET server_group=? WHERE uid=?`, group, uid)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			return fmt.Errorf("unknown identity %s", uid)
		}
		return nil
	})
	return group, err
}
