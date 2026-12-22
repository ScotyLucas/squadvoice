package auth

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"path/filepath"
	"regexp"
	"testing"
	"time"
)

const fp = "aa:bb:cc"

func newKey(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey, string) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return pub, priv, base64.StdEncoding.EncodeToString(pub)
}

func sign(priv ed25519.PrivateKey, c *Challenge, fingerprint string) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, SignedMessage(c.ServerID, c.Nonce, fingerprint, c.PublicKeyB64)))
}

func TestUIDFormat(t *testing.T) {
	pub, _, _ := newKey(t)
	uid := UID(pub)
	if !regexp.MustCompile(`^[A-Za-z0-9_-]{27}$`).MatchString(uid) {
		t.Fatalf("uid %q", uid)
	}
	if UID(pub) != uid {
		t.Fatal("uid not deterministic")
	}
	// Known vector: all-zero key.
	if got := UID(make([]byte, 32)); got != "Zmh6rfhivXdsj8GLjp-OIAiXFIVu4jOzkCpZHQ1fKSU"[:27] {
		t.Fatalf("zero-key uid %q", got)
	}
}

func TestHandshakeSuccess(t *testing.T) {
	_, priv, pubB64 := newKey(t)
	c, err := NewChallenge("server-1", pubB64)
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Verify(sign(priv, c, fp), fp, "AA:BB:CC", time.Now()); err != nil {
		t.Fatalf("verify: %v", err)
	}
}

func TestHandshakeFailures(t *testing.T) {
	_, priv, pubB64 := newKey(t)
	_, otherPriv, _ := newKey(t)

	t.Run("wrong key", func(t *testing.T) {
		c, _ := NewChallenge("s", pubB64)
		if err := c.Verify(sign(otherPriv, c, fp), fp, fp, time.Now()); err != ErrBadSignature {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("signature over other nonce", func(t *testing.T) {
		c1, _ := NewChallenge("s", pubB64)
		c2, _ := NewChallenge("s", pubB64)
		if err := c2.Verify(sign(priv, c1, fp), fp, fp, time.Now()); err != ErrBadSignature {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("signature for other server", func(t *testing.T) {
		c, _ := NewChallenge("s", pubB64)
		other := &Challenge{ServerID: "evil", Nonce: c.Nonce, PublicKeyB64: c.PublicKeyB64}
		sig := sign(priv, other, fp)
		if err := c.Verify(sig, fp, fp, time.Now()); err != ErrBadSignature {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("MITM fingerprint", func(t *testing.T) {
		// Client saw the attacker's cert and honestly signed that fingerprint;
		// the real server must reject it.
		c, _ := NewChallenge("s", pubB64)
		if err := c.Verify(sign(priv, c, "11:22:33"), "11:22:33", fp, time.Now()); err != ErrFingerprint {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("fingerprint swapped after signing", func(t *testing.T) {
		c, _ := NewChallenge("s", pubB64)
		if err := c.Verify(sign(priv, c, "11:22:33"), fp, fp, time.Now()); err != ErrBadSignature {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("expired", func(t *testing.T) {
		c, _ := NewChallenge("s", pubB64)
		if err := c.Verify(sign(priv, c, fp), fp, fp, time.Now().Add(ChallengeTTL+time.Second)); err != ErrChallengeExpired {
			t.Fatalf("got %v", err)
		}
	})
	t.Run("replay", func(t *testing.T) {
		c, _ := NewChallenge("s", pubB64)
		sig := sign(priv, c, fp)
		if err := c.Verify(sig, fp, fp, time.Now()); err != nil {
			t.Fatal(err)
		}
		if err := c.Verify(sig, fp, fp, time.Now()); err != ErrChallengeExpired {
			t.Fatalf("replay got %v", err)
		}
	})
	t.Run("one attempt only", func(t *testing.T) {
		c, _ := NewChallenge("s", pubB64)
		_ = c.Verify("garbage", fp, fp, time.Now())
		if err := c.Verify(sign(priv, c, fp), fp, fp, time.Now()); err != ErrChallengeExpired {
			t.Fatalf("second attempt got %v", err)
		}
	})
	t.Run("malformed", func(t *testing.T) {
		if _, err := NewChallenge("s", "not-base64!"); err != ErrBadPublicKey {
			t.Fatalf("got %v", err)
		}
		if _, err := NewChallenge("s", base64.StdEncoding.EncodeToString([]byte("short"))); err != ErrBadPublicKey {
			t.Fatalf("got %v", err)
		}
		c, _ := NewChallenge("s", pubB64)
		if err := c.Verify("AAAA", fp, fp, time.Now()); err != ErrBadSignature {
			t.Fatalf("got %v", err)
		}
	})
}

func TestPasswordsAndTokens(t *testing.T) {
	if !PasswordsEqual("pw", "pw") || PasswordsEqual("pw", "PW") || PasswordsEqual("", "x") {
		t.Fatal("PasswordsEqual")
	}
	tok, hash, err := NewPrivilegeToken()
	if err != nil {
		t.Fatal(err)
	}
	if HashToken(" "+tok+"\n") != hash {
		t.Fatal("token hash should ignore surrounding whitespace")
	}
	tok2, _, _ := NewPrivilegeToken()
	if tok == tok2 {
		t.Fatal("tokens not random")
	}
}

func TestCertGeneration(t *testing.T) {
	dir := t.TempDir()
	cf, kf := filepath.Join(dir, "c.pem"), filepath.Join(dir, "k.pem")
	_, fp1, gen, err := LoadOrCreateCert(cf, kf)
	if err != nil || !gen {
		t.Fatalf("generate: %v %v", err, gen)
	}
	if !regexp.MustCompile(`^([0-9a-f]{2}:){31}[0-9a-f]{2}$`).MatchString(fp1) {
		t.Fatalf("fingerprint format %q", fp1)
	}
	_, fp2, gen, err := LoadOrCreateCert(cf, kf)
	if err != nil || gen || fp1 != fp2 {
		t.Fatalf("reload: %v %v %s %s", err, gen, fp1, fp2)
	}
}
