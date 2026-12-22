package signaling

import (
	"encoding/json"
	"fmt"

	"squadvoice/server/internal/channels"
	"squadvoice/server/internal/permissions"
)

// ProtocolVersion is the protocol version implemented by this server.
const ProtocolVersion = 1

// envelope is an incoming message (docs/protocol.md §1.1).
type envelope struct {
	T  string          `json:"t"`
	ID int64           `json:"id,omitempty"`
	D  json.RawMessage `json:"d,omitempty"`
}

// outMsg is an outgoing message.
type outMsg struct {
	T  string `json:"t"`
	Re int64  `json:"re,omitempty"`
	D  any    `json:"d,omitempty"`
}

// Error codes (docs/protocol.md §1.3).
const (
	CodeBadRequest         = "bad_request"
	CodeUnknownType        = "unknown_type"
	CodeNotAuthenticated   = "not_authenticated"
	CodeAuthFailed         = "auth_failed"
	CodeBadServerPassword  = "bad_server_password"
	CodeBadChannelPassword = "bad_channel_password"
	CodeBanned             = "banned"
	CodeServerFull         = "server_full"
	CodeChannelFull        = "channel_full"
	CodeNoPermission       = "no_permission"
	CodeNotFound           = "not_found"
	CodeInvalidState       = "invalid_state"
	CodeRateLimited        = "rate_limited"
	CodeProtocolVersion    = "protocol_version"
	CodeInternal           = "internal"
)

// WebSocket close codes (docs/protocol.md §10).
const (
	CloseKicked          = 4000
	CloseHandshakeFailed = 4001
	CloseBanned          = 4002
	CloseProtocolError   = 4003
	CloseTimeout         = 4004
	CloseReplaced        = 4005
)

// protoError is returned by handlers and sent as an "error" response.
type protoError struct {
	Code    string
	Message string
	Extra   map[string]any
}

func (e *protoError) Error() string { return e.Code + ": " + e.Message }

func perr(code, format string, a ...any) *protoError {
	return &protoError{Code: code, Message: fmt.Sprintf(format, a...)}
}

func (e *protoError) payload() map[string]any {
	m := map[string]any{"code": e.Code, "message": e.Message}
	for k, v := range e.Extra {
		m[k] = v
	}
	return m
}

// ---- payloads ----

type helloReq struct {
	Protocol      int    `json:"protocol"`
	Client        string `json:"client"`
	ClientVersion string `json:"client_version"`
	Platform      string `json:"platform"`
	PublicKey     string `json:"public_key"`
	Nickname      string `json:"nickname"`
}

type challengeResp struct {
	Nonce            string `json:"nonce"`
	ServerID         string `json:"server_id"`
	ServerName       string `json:"server_name"`
	CertFingerprint  string `json:"cert_fingerprint"`
	PasswordRequired bool   `json:"password_required"`
	Protocol         int    `json:"protocol"`
}

type authReq struct {
	Signature      string `json:"signature"`
	ServerPassword string `json:"server_password"`
	TLSFingerprint string `json:"tls_fingerprint"`
}

type serverInfo struct {
	Name             string `json:"name"`
	WelcomeMessage   string `json:"welcome_message"`
	MaxClients       int    `json:"max_clients"`
	Version          string `json:"version"`
	DefaultChannelID int64  `json:"default_channel_id"`
	MaxChatLength    int    `json:"max_chat_length"`
}

type iceConfig struct {
	Servers []any `json:"servers"`
	// MediaPort is the server's UDP media port (0 = voice unavailable).
	MediaPort int `json:"media_port"`
}

type welcomeResp struct {
	ClientID      int                       `json:"client_id"`
	UID           string                    `json:"uid"`
	Nickname      string                    `json:"nickname"`
	Server        serverInfo                `json:"server"`
	Permissions   []string                  `json:"permissions"`
	ServerGroups  []permissions.ServerGroup `json:"server_groups"`
	MyServerGroup string                    `json:"my_server_group"`
	Channels      []channels.Info           `json:"channels"`
	Clients       []clientInfo              `json:"clients"`
	ICE           iceConfig                 `json:"ice"`
}

// clientInfo is the protocol Client object (docs/protocol.md §5.1).
type clientInfo struct {
	ClientID      int         `json:"client_id"`
	UID           string      `json:"uid"`
	Nickname      string      `json:"nickname"`
	ChannelID     int64       `json:"channel_id"`
	ServerGroup   string      `json:"server_group"`
	ChannelGroup  string      `json:"channel_group"`
	TalkPower     int         `json:"talk_power"`
	CanTalk       bool        `json:"can_talk"`
	Muted         bool        `json:"muted"`
	Deafened      bool        `json:"deafened"`
	Speaking      bool        `json:"speaking"`
	ScreenSharing bool        `json:"screen_sharing"`
	Screen        *screenInfo `json:"screen,omitempty"`
	CameraSharing bool        `json:"camera_sharing"`
	Camera        *videoInfo  `json:"camera,omitempty"`
	Away          bool        `json:"away"`
	AwayMessage   string      `json:"away_message"`
}

type channelJoinReq struct {
	ChannelID int64  `json:"channel_id"`
	Password  string `json:"password"`
}

type clientUpdateReq struct {
	Nickname    *string `json:"nickname"`
	Muted       *bool   `json:"muted"`
	Deafened    *bool   `json:"deafened"`
	Away        *bool   `json:"away"`
	AwayMessage *string `json:"away_message"`
}

type voiceSpeakingReq struct {
	Speaking bool `json:"speaking"`
}

type rtcSDP struct {
	SDP string `json:"sdp"`
	Rev int    `json:"rev"`
}

type rtcCandidate struct {
	Candidate     *string `json:"candidate"`
	SDPMid        *string `json:"sdp_mid"`
	SDPMLineIndex *uint16 `json:"sdp_mline_index"`
}

type privilegeRedeemReq struct {
	Token string `json:"token"`
}
