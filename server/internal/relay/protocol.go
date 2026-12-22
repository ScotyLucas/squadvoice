// Package relay makes a SquadVoice server reachable through a publicly
// reachable relay host, for servers behind CGNAT or double NAT (docs/hosting.md).
//
// The relay ("squadvoice-server relay", e.g. on a small VPS) listens on a
// public port for clients (TCP signaling and UDP media, both on the same
// number) and on a control port for the home server. The home server dials
// out to the control port over TLS and keeps a multiplexed tunnel (yamux):
//
//   - Every client TCP connection becomes a tunnel stream. The relay copies the
//     raw bytes, so the client's TLS session ends at the home server: the
//     relay can't read or alter signaling (the client pins the home server's
//     certificate as always).
//   - UDP datagrams travel on one dedicated stream, tagged with the client's
//     address. Media stays DTLS-SRTP encrypted end to end.
//
// The relay key ("svr1:<secret>:<fingerprint>") authenticates the home server
// to the relay and pins the relay's certificate.
package relay

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"strings"
)

const (
	keyPrefix     = "svr1"
	authMagic     = "SVRELAY1"
	maxDatagram   = 1500
	maxAddrLen    = 64
	statusOK      = 1
	statusBadAuth = 2
)

// Key is a parsed relay key.
type Key struct {
	Secret      []byte
	Fingerprint string // lowercase hex with colons (as printed by the server)
}

// NewSecret returns a random 24-byte secret.
func NewSecret() ([]byte, error) {
	b := make([]byte, 24)
	_, err := rand.Read(b)
	return b, err
}

// String renders the key as "svr1:<base64url secret>:<hex fingerprint>".
func (k Key) String() string {
	return keyPrefix + ":" + base64.RawURLEncoding.EncodeToString(k.Secret) + ":" + strings.ReplaceAll(k.Fingerprint, ":", "")
}

// ParseKey parses a relay key.
func ParseKey(s string) (Key, error) {
	parts := strings.Split(strings.TrimSpace(s), ":")
	if len(parts) != 3 || parts[0] != keyPrefix {
		return Key{}, errors.New("invalid relay key (expected svr1:<secret>:<fingerprint>)")
	}
	secret, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil || len(secret) < 16 {
		return Key{}, errors.New("invalid relay key secret")
	}
	fp := strings.ToLower(parts[2])
	raw, err := hex.DecodeString(fp)
	if err != nil || len(raw) != sha256.Size {
		return Key{}, errors.New("invalid relay key fingerprint")
	}
	pairs := make([]string, len(raw))
	for i, b := range raw {
		pairs[i] = fmt.Sprintf("%02x", b)
	}
	return Key{Secret: secret, Fingerprint: strings.Join(pairs, ":")}, nil
}

// ---- datagram frames: [u16 payload len][u8 addr len][addr "ip:port"][payload] ----

func writeDatagram(w io.Writer, addr string, payload []byte) error {
	if len(addr) > maxAddrLen || len(payload) > maxDatagram {
		return errors.New("datagram too large")
	}
	buf := make([]byte, 3+len(addr)+len(payload))
	binary.BigEndian.PutUint16(buf, uint16(len(payload)))
	buf[2] = byte(len(addr))
	copy(buf[3:], addr)
	copy(buf[3+len(addr):], payload)
	_, err := w.Write(buf)
	return err
}

func readDatagram(r io.Reader, buf []byte) (addr string, payload []byte, err error) {
	var hdr [3]byte
	if _, err = io.ReadFull(r, hdr[:]); err != nil {
		return "", nil, err
	}
	n := int(binary.BigEndian.Uint16(hdr[:2]))
	al := int(hdr[2])
	if n > maxDatagram || al > maxAddrLen || al == 0 {
		return "", nil, errors.New("invalid datagram frame")
	}
	if _, err = io.ReadFull(r, buf[:al+n]); err != nil {
		return "", nil, err
	}
	return string(buf[:al]), buf[al : al+n], nil
}

// ---- stream header for client TCP connections: [u8 len][addr "ip:port"] ----

func writeStreamHeader(w io.Writer, addr string) error {
	if len(addr) > maxAddrLen {
		return errors.New("address too long")
	}
	_, err := w.Write(append([]byte{byte(len(addr))}, addr...))
	return err
}

func readStreamHeader(r io.Reader) (string, error) {
	var l [1]byte
	if _, err := io.ReadFull(r, l[:]); err != nil {
		return "", err
	}
	b := make([]byte, l[0])
	if _, err := io.ReadFull(r, b); err != nil {
		return "", err
	}
	return string(b), nil
}

// ---- auth on the first stream: magic, secret; reply: status, public port ----

func writeAuth(w io.Writer, secret []byte) error {
	buf := append([]byte(authMagic), byte(len(secret)))
	_, err := w.Write(append(buf, secret...))
	return err
}

func readAuth(r io.Reader) ([]byte, error) {
	buf := make([]byte, len(authMagic)+1)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, err
	}
	if string(buf[:len(authMagic)]) != authMagic {
		return nil, errors.New("not a SquadVoice relay client")
	}
	secret := make([]byte, buf[len(authMagic)])
	_, err := io.ReadFull(r, secret)
	return secret, err
}

func writeAuthReply(w io.Writer, status byte, port uint16) error {
	b := []byte{status, 0, 0}
	binary.BigEndian.PutUint16(b[1:], port)
	_, err := w.Write(b)
	return err
}

func readAuthReply(r io.Reader) (status byte, port uint16, err error) {
	var b [3]byte
	if _, err = io.ReadFull(r, b[:]); err != nil {
		return 0, 0, err
	}
	return b[0], binary.BigEndian.Uint16(b[1:]), nil
}

// parseUDPAddr parses "ip:port".
func parseUDPAddr(s string) (*net.UDPAddr, error) {
	ap, err := netipParseAddrPort(s)
	if err != nil {
		return nil, err
	}
	// Dual-stack sockets report IPv4 clients as ::ffff:a.b.c.d; media is IPv4.
	return net.UDPAddrFromAddrPort(netip.AddrPortFrom(ap.Addr().Unmap(), ap.Port())), nil
}
