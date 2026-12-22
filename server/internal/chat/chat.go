// Package chat defines per-channel text messages (docs/protocol.md §6).
// Persistence lives in internal/store, delivery in internal/signaling.
package chat

import (
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	// MaxLength is the maximum message length in characters (after trimming).
	MaxLength = 2000
	// HistoryDefault / HistoryMax bound one chat.history page.
	HistoryDefault = 50
	HistoryMax     = 100
	// MaxLines limits newlines so a single message cannot flood the view.
	MaxLines = 50
)

// Message is the protocol Message object.
type Message struct {
	ID             int64  `json:"id"`
	ChannelID      int64  `json:"channel_id"`
	AuthorUID      string `json:"author_uid"`
	AuthorNickname string `json:"author_nickname"`
	Text           string `json:"text"`
	TS             int64  `json:"ts"`
}

var (
	ErrEmpty    = errors.New("message is empty")
	ErrTooLong  = errors.New("message is too long")
	ErrTooMany  = errors.New("message has too many lines")
	ErrBadChars = errors.New("message contains invalid characters")
)

// Normalize validates a message text and returns it trimmed, with CRLF
// turned into LF. Plain text only: newlines and tabs are the only control
// characters allowed.
func Normalize(text string) (string, error) {
	if !utf8.ValidString(text) {
		return "", ErrBadChars
	}
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.TrimSpace(text)
	if text == "" {
		return "", ErrEmpty
	}
	if utf8.RuneCountInString(text) > MaxLength {
		return "", ErrTooLong
	}
	if strings.Count(text, "\n") >= MaxLines {
		return "", ErrTooMany
	}
	for _, r := range text {
		if r == '\n' || r == '\t' {
			continue
		}
		// Control characters and bidi overrides (used to disguise text).
		if unicode.IsControl(r) || (r >= 0x202A && r <= 0x202E) || (r >= 0x2066 && r <= 0x2069) {
			return "", ErrBadChars
		}
	}
	return text, nil
}

// ClampLimit returns a valid history page size.
func ClampLimit(n int) int {
	if n <= 0 {
		return HistoryDefault
	}
	return min(n, HistoryMax)
}
