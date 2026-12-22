package auth

import (
	"errors"
	"io/fs"
	"os"
	"strings"
)

// TokenStore is the persistence needed for the first-start admin token.
type TokenStore interface {
	GetMeta(key string) (string, error)
	SetMeta(key, value string) error
	CreatePrivilegeToken(tokenHash, group string, uses int) error
	PrivilegeTokenExists(tokenHash string) (bool, error)
}

const metaAdminTokenIssued = "admin_token_issued"

// EnsureAdminToken issues the one-time admin privilege token on first start
// and writes it to file. On later starts it returns the token again while it is
// unredeemed and the file still exists; otherwise it returns "".
func EnsureAdminToken(st TokenStore, file, adminGroup string) (token string, fresh bool, err error) {
	issued, err := st.GetMeta(metaAdminTokenIssued)
	if err != nil {
		return "", false, err
	}
	if issued == "" {
		tok, err := IssueAdminToken(st, file, adminGroup)
		if err != nil {
			return "", false, err
		}
		if err := st.SetMeta(metaAdminTokenIssued, "1"); err != nil {
			return "", false, err
		}
		return tok, true, nil
	}
	data, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	tok := strings.TrimSpace(string(data))
	ok, err := st.PrivilegeTokenExists(HashToken(tok))
	if err != nil || !ok {
		return "", false, err
	}
	return tok, false, nil
}

// IssueAdminToken creates a new one-use admin privilege token and writes it
// to file (used on first start and by the new-admin-token command).
func IssueAdminToken(st TokenStore, file, adminGroup string) (string, error) {
	tok, hash, err := NewPrivilegeToken()
	if err != nil {
		return "", err
	}
	if err := st.CreatePrivilegeToken(hash, adminGroup, 1); err != nil {
		return "", err
	}
	if err := os.WriteFile(file, []byte(tok+"\n"), 0o600); err != nil {
		return "", err
	}
	return tok, nil
}

// RemoveAdminTokenFileIf deletes file if it contains the token with tokenHash.
func RemoveAdminTokenFileIf(file, tokenHash string) error {
	data, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if HashToken(string(data)) != tokenHash {
		return nil
	}
	return os.Remove(file)
}
