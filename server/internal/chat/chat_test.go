package chat

import (
	"errors"
	"strings"
	"testing"
)

func TestNormalize(t *testing.T) {
	cases := []struct {
		in, want string
		err      error
	}{
		{"  gg  ", "gg", nil},
		{"line1\r\nline2", "line1\nline2", nil},
		{"a\tb", "a\tb", nil},
		{"Szia, Máté! 🎮", "Szia, Máté! 🎮", nil},
		{"   \n\t ", "", ErrEmpty},
		{"bell\a", "", ErrBadChars},
		{"evil‮txt.exe", "", ErrBadChars},
		{"bad \xff utf8", "", ErrBadChars},
		{strings.Repeat("é", MaxLength), strings.Repeat("é", MaxLength), nil},
		{strings.Repeat("é", MaxLength+1), "", ErrTooLong},
		{strings.Repeat("x\n", MaxLines) + "x", "", ErrTooMany},
	}
	for _, c := range cases {
		got, err := Normalize(c.in)
		if !errors.Is(err, c.err) || got != c.want {
			t.Errorf("Normalize(%q) = %q, %v; want %q, %v", c.in, got, err, c.want, c.err)
		}
	}
}

func TestClampLimit(t *testing.T) {
	for in, want := range map[int]int{0: HistoryDefault, -3: HistoryDefault, 10: 10, 500: HistoryMax} {
		if got := ClampLimit(in); got != want {
			t.Errorf("ClampLimit(%d) = %d, want %d", in, got, want)
		}
	}
}
