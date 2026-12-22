// Package auth implements identity verification (Ed25519 challenge-response),
// the TLS certificate, and privilege tokens (docs/protocol.md §2, §3, §9).
package auth

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// SignaturePrefix is the domain separation string of the auth signature.
const SignaturePrefix = "SQUADVOICE-AUTH-V1"

// ChallengeTTL is how long a nonce may be answered.
const ChallengeTTL = 30 * time.Second

var (
	ErrBadPublicKey     = errors.New("invalid public key")
	ErrBadSignature     = errors.New("invalid signature")
	ErrChallengeExpired = errors.New("challenge expired or already used")
	ErrFingerprint      = errors.New("TLS fingerprint mismatch")
)

// ParsePublicKey decodes a base64 raw 32-byte Ed25519 public key.
func ParsePublicKey(b64 string) (ed25519.PublicKey, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(raw) != ed25519.PublicKeySize {
		return nil, ErrBadPublicKey
	}
	return ed25519.PublicKey(raw), nil
}

// UID derives the persistent identity id from a public key:
// first 27 chars of base64url_nopad(sha256(pub)).
func UID(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return base64.RawURLEncoding.EncodeToString(sum[:])[:27]
}

// SignedMessage builds the exact byte string a client signs.
func SignedMessage(serverID, nonce, tlsFingerprint, publicKey string) []byte {
	return []byte(strings.Join([]string{SignaturePrefix, serverID, nonce, tlsFingerprint, publicKey}, "\n"))
}

// Challenge is an outstanding login challenge for one connection.
type Challenge struct {
	PublicKey    ed25519.PublicKey
	PublicKeyB64 string
	Nonce        string
	ServerID     string
	issued       time.Time
	once         sync.Once
}

// NewChallenge creates a challenge for the given public key (base64).
func NewChallenge(serverID, publicKeyB64 string) (*Challenge, error) {
	pub, err := ParsePublicKey(publicKeyB64)
	if err != nil {
		return nil, err
	}
	n := make([]byte, 32)
	if _, err := rand.Read(n); err != nil {
		return nil, err
	}
	return &Challenge{
		PublicKey:    pub,
		PublicKeyB64: publicKeyB64,
		Nonce:        base64.StdEncoding.EncodeToString(n),
		ServerID:     serverID,
		issued:       time.Now(),
	}, nil
}

// Verify checks the client's answer. A challenge can be verified only once,
// whatever the outcome. ownFingerprint is the server's certificate fingerprint;
// clientFingerprint is what the client observed and signed.
func (c *Challenge) Verify(signatureB64, clientFingerprint, ownFingerprint string, now time.Time) error {
	first := false
	c.once.Do(func() { first = true })
	if !first || now.Sub(c.issued) > ChallengeTTL {
		return ErrChallengeExpired
	}
	sig, err := base64.StdEncoding.DecodeString(signatureB64)
	if err != nil || len(sig) != ed25519.SignatureSize {
		return ErrBadSignature
	}
	msg := SignedMessage(c.ServerID, c.Nonce, clientFingerprint, c.PublicKeyB64)
	if !ed25519.Verify(c.PublicKey, msg, sig) {
		return ErrBadSignature
	}
	if !FingerprintsEqual(clientFingerprint, ownFingerprint) {
		return ErrFingerprint
	}
	return nil
}

// FingerprintsEqual compares two fingerprints case-insensitively in constant time.
func FingerprintsEqual(a, b string) bool {
	a, b = strings.ToLower(a), strings.ToLower(b)
	return len(a) == len(b) && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// PasswordsEqual compares the server password in constant time.
func PasswordsEqual(given, want string) bool {
	g := sha256.Sum256([]byte(given))
	w := sha256.Sum256([]byte(want))
	return subtle.ConstantTimeCompare(g[:], w[:]) == 1
}

// NewServerID returns a random persistent server id (base64url, 16 bytes).
func NewServerID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// NewPrivilegeToken returns a random human-copyable token and its storage hash.
func NewPrivilegeToken() (token, hash string, err error) {
	b := make([]byte, 24)
	if _, err := rand.Read(b); err != nil {
		return "", "", err
	}
	token = "sv-" + base64.RawURLEncoding.EncodeToString(b)
	return token, HashToken(token), nil
}

// HashToken returns the storage hash of a privilege token.
func HashToken(token string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(token)))
	return fmt.Sprintf("%x", sum)
}
