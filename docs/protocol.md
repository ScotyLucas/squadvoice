# SquadVoice Protocol — v1

This document is the **single source of truth** for communication between the
SquadVoice server (`/server`) and the SquadVoice client (`/client`). Neither side
imports code from the other; both implement this spec.

- Protocol version: **1**
- Signaling transport: WebSocket over TLS, `wss://<host>:9988/ws` (port configurable)
- Media transport: WebRTC (ICE/DTLS-SRTP) to the server's SFU, all media on a single
  UDP port, default **9988** (ICE UDP mux, configurable; the same number as the TCP
  signaling port by default, which doesn't collide because the protocols differ)
- Encoding: UTF-8 JSON, one message per WebSocket text frame. Binary frames are rejected.
- Max frame size: 64 KiB. Larger frames close the connection with code `1009`.

---

## 1. Conventions

### 1.1 Envelope

Every message is a JSON object:

```json
{ "t": "channel.join", "id": 17, "d": { "channel_id": 3 } }
```

| Field | Type   | Meaning |
|-------|--------|---------|
| `t`   | string | Message type (dotted, lowercase). Required. |
| `id`  | int    | Client-chosen request id (1…2^31). Present on **requests** that expect a reply. |
| `re`  | int    | On a **response**, the `id` of the request it answers. |
| `d`   | object | Payload. May be omitted when empty. |

Message kinds:

- **Request** (client → server): has `id`. The server answers with exactly one
  response carrying `re` = that id.
- **Response** (server → client): `t` is either `"ok"` or `"error"`, has `re`.
  - `{"t":"ok","re":17,"d":{...result...}}`
  - `{"t":"error","re":17,"d":{"code":"no_permission","message":"..."}}`
- **Event** (server → client): no `id`/`re`. Broadcast state changes.
- **Notification** (client → server, no reply): no `id`. Used for high-frequency
  messages (`voice.speaking`, `rtc.candidate`, `ping`).

A successful request's effects are usually *also* broadcast as an event (including to the
requester). Clients SHOULD update their state from events, and use the `ok` response only
to resolve the pending promise / show errors. Ordering guarantee: the server sends the
`ok` response *after* the corresponding event(s) on the same connection.

### 1.2 Identifiers and types

| Name          | Type   | Notes |
|---------------|--------|-------|
| `channel_id`  | int64  | Persistent, > 0. `0` means "root" when used as a parent. |
| `client_id`   | int    | Per-connection session id, > 0, unique while connected, reused never within a server run. |
| `uid`         | string | Persistent identity id. `base64url(sha256(public_key))[0:27]` (no padding). |
| `message_id`  | int64  | Persistent chat message id, increasing. |
| `group_id`    | string | Server group id: `"admin"`, `"moderator"`, `"guest"` (v1 fixed set). |
| `cgroup_id`   | string | Channel group id: `"channel_admin"`, `"operator"`, `"member"`. |
| timestamps    | int64  | Unix milliseconds, UTC. |
| binary data   | string | Standard base64 **with** padding unless stated otherwise. |

Unknown fields MUST be ignored by both sides (forward compatibility). Unknown message
types: the server replies `error` / `unknown_type` to requests and ignores notifications;
the client ignores unknown events.

### 1.3 Error codes

| Code | Meaning |
|------|---------|
| `bad_request` | Malformed payload / missing field / invalid value. |
| `unknown_type` | Message type not supported. |
| `not_authenticated` | Message sent before handshake completed. |
| `auth_failed` | Signature invalid or challenge expired. |
| `bad_server_password` | Server password missing/wrong. |
| `bad_channel_password` | Channel password missing/wrong. |
| `banned` | Identity or IP is banned (`d.reason`, `d.expires_at` or `null`). |
| `server_full` | `max_clients` reached. |
| `channel_full` | Channel `max_clients` reached. |
| `no_permission` | Caller lacks the required permission (`d.permission`). |
| `not_found` | Referenced channel/client/message/ban does not exist. |
| `invalid_state` | E.g. screen share stop while not sharing, join while already in channel. |
| `rate_limited` | Too many requests (`d.retry_after_ms`). |
| `protocol_version` | Unsupported protocol version (`d.supported: [1]`). |
| `internal` | Server error. |

### 1.4 Rate limits (server-enforced, defaults)

- Requests overall: 30/s burst, 10/s sustained per connection.
- `chat.send`: 5 per 5 s.
- `voice.speaking`: 20/s (excess dropped silently).
- `rtc.*` notifications: 200 burst, 50/s sustained (excess dropped silently).
Notifications with their own limit do not count against the overall request limit.
Exceeding by a large margin (10× sustained for 5 s) disconnects with `rate_limited`.

### 1.5 Keepalive

The client sends `{"t":"ping"}` every 15 s; the server answers `{"t":"pong"}`.
The server also uses WebSocket ping frames. A connection with no traffic for 45 s is
closed and the client is removed (`client.left` with `reason: "timeout"`).

---

## 2. TLS and trust-on-first-use (TOFU)

1. On first start the server generates an ECDSA P-256 self-signed certificate
   (`squadvoice-cert.pem` / `squadvoice-key.pem`, 10-year validity) unless the operator
   configured their own cert/key.
2. The **fingerprint** is `sha256(leaf certificate DER)`, rendered as lowercase hex with
   `:` separators (e.g. `ab:cd:...`, 95 chars). The server prints it at startup.
3. The client does **not** use the system CA store for SquadVoice servers. On first
   connection to a bookmark (`host:port`) it shows the fingerprint and asks the user to
   trust it; the fingerprint is then pinned in the bookmark. On later connections a
   mismatch aborts the connection *before any message is sent* and shows a prominent
   warning (possible MITM or the server regenerated its cert).
4. The client's observed fingerprint is also bound into the identity signature (§3),
   so a MITM proxy with a different certificate cannot relay a valid login.

> In the Tauri client, the TLS WebSocket is opened by the Rust shell (custom certificate
> verifier, which reports the observed fingerprint). In browser dev mode the browser does
> TLS validation itself and the client falls back to the fingerprint advertised in
> `auth.challenge` (insecure; dev only).

---

## 3. Handshake

Before the handshake completes, only `ping`, `hello` and `auth` are accepted. The
handshake must complete within 10 s of the WebSocket opening.

### 3.1 Identity

- Each client identity is an **Ed25519** keypair generated locally on first launch.
- `public_key` is the raw 32-byte key, base64.
- `uid` = first 27 characters of `base64url_nopad(sha256(raw_public_key))`.
- No email, phone or account password. Losing the private key = losing the identity
  (and its server groups). The client allows export/import.

### 3.2 Flow

```
client                                   server
  | ---- hello ----------------------------> |
  | <--- auth.challenge -------------------- |
  | ---- auth ------------------------------> |   (verifies signature, password, bans, slots)
  | <--- welcome (full state snapshot) ----- |
  |      ... events / requests ...           |
```

#### `hello` (client → server, request)

```json
{ "t": "hello", "id": 1, "d": {
    "protocol": 1,
    "client": "SquadVoice", "client_version": "0.1.0", "platform": "windows",
    "public_key": "<base64 32 bytes>",
    "nickname": "Máté"
} }
```

`nickname`: 1–32 chars after trimming, no control characters. If another connected
client already uses it, the server appends a suffix (`Máté (2)`).

The server answers with an **event-shaped response** `auth.challenge` (it carries `re`):

#### `auth.challenge` (server → client)

```json
{ "t": "auth.challenge", "re": 1, "d": {
    "nonce": "<base64 32 random bytes>",
    "server_id": "<base64url 16 bytes, persistent per server install>",
    "server_name": "My Squad",
    "cert_fingerprint": "ab:cd:...",
    "password_required": true,
    "protocol": 1
} }
```

The nonce is valid for 30 s and for exactly one `auth` attempt.

#### `auth` (client → server, request)

```json
{ "t": "auth", "id": 2, "d": {
    "signature": "<base64 64 bytes>",
    "server_password": "optional string",
    "tls_fingerprint": "ab:cd:..."
} }
```

`signature` = Ed25519 signature over the UTF-8 bytes of:

```
SQUADVOICE-AUTH-V1\n<server_id>\n<nonce>\n<tls_fingerprint>\n<public_key>
```

(each field exactly as transmitted, `\n` = 0x0A, no trailing newline).
`tls_fingerprint` is the fingerprint the **client observed** (§2). The server verifies the
signature against the `public_key` from `hello` and checks that `tls_fingerprint` equals
its own certificate fingerprint.

Server checks, in order: signature → identity ban → IP ban → server password →
`max_clients`. On failure it sends `error` (`auth_failed`, `banned`,
`bad_server_password`, `server_full`) and closes the WebSocket (code 4001).
Failed password attempts are rate limited per IP (5/min).

#### `welcome` (server → client, response to `auth`)

```json
{ "t": "welcome", "re": 2, "d": {
    "client_id": 12,
    "uid": "Qm9...",
    "nickname": "Máté",
    "server": {
        "name": "My Squad",
        "welcome_message": "Have fun!",
        "max_clients": 64,
        "version": "0.1.0",
        "default_channel_id": 1,
        "max_chat_length": 2000
    },
    "permissions": ["channel.create", "..."],
    "server_groups": [ { "id": "guest", "name": "Guest", "talk_power": 10 } ],
    "my_server_group": "guest",
    "channels": [ /* Channel objects, §4.1, all channels */ ],
    "clients":  [ /* Client objects, §5.1, all connected clients incl. self */ ],
    "ice": { "servers": [], "media_port": 9988 }
} }
```

After `welcome` the client is placed into the **default channel**: the server
broadcasts `client.joined` for the new client (with `channel_id` set) to all *other*
clients; the welcome snapshot already contains the new client itself. Voice is not active until the client completes WebRTC setup
(§7).

`ice.servers` is a list of `RTCIceServer`-shaped objects (`urls`, `username`,
`credential`) the client passes to `RTCPeerConnection`; empty by default (the server is
reachable directly; it is ICE-lite with a fixed public address). `ice.media_port` is the
server's UDP media port; `0` means the server has no voice.

---

## 4. Channels

### 4.1 Channel object

```json
{
  "id": 3,
  "parent_id": 0,
  "order": 2,
  "name": "Gaming",
  "topic": "CS2 tonight",
  "description": "",
  "has_password": false,
  "max_clients": 0,
  "needed_talk_power": 0,
  "is_default": false,
  "codec_bitrate": 64000
}
```

- `parent_id` `0` = top level. The tree is ordered by `order` (ascending, contiguous
  0..n-1) among siblings.
- `max_clients` `0` = unlimited.
- `codec_bitrate`: Opus bitrate hint in bits/s (6000–128000), applied by the client to
  its sender (`RTCRtpSender.setParameters`).
- Exactly one channel has `is_default: true`; it cannot be deleted or password-protected.

### 4.2 Events

| Event | Payload |
|-------|---------|
| `channel.created` | `{ "channel": Channel }` |
| `channel.updated` | `{ "channel": Channel }` (full object) |
| `channel.deleted` | `{ "channel_id": 3 }` (one event per deleted channel, children first) |
| `channel.reordered` | `{ "parent_id": 0, "order": [1, 5, 3] }` — sibling ids in new order (after create/move/delete) |

Moves are expressed as `channel.updated` (new `parent_id`) followed by
`channel.reordered` for the old and new parent.

### 4.3 Requests (admin)

| Request | Payload | Permission |
|---------|---------|------------|
| `channel.create` | `{ parent_id, name, after_id?, topic?, description?, password?, max_clients?, needed_talk_power?, codec_bitrate? }` → `ok {channel_id}` | `channel.create` |
| `channel.update` | `{ channel_id, name?, topic?, description?, password?, max_clients?, needed_talk_power?, codec_bitrate?, is_default? }` | `channel.modify` (or channel group `channel_admin` of that channel or an ancestor) |
| `channel.delete` | `{ channel_id }` | `channel.delete` |
| `channel.move` | `{ channel_id, parent_id, after_id }` | `channel.modify` |

- `after_id`: sibling to place after; `0` or omitted = first position.
- `password`: `""` removes the password; omitted = unchanged.
- `name`: 1–40 chars, unique among siblings (case-insensitive).
- `channel.move` cannot make a channel its own descendant (`bad_request`).
  Max depth: 8.
- `channel.delete` deletes the subtree. Clients inside are moved to the default channel
  (`client.moved` with `reason: "channel_deleted"`, sent before the `channel.deleted`
  events). Chat history of deleted channels is deleted.
- `channel.create` cannot set `is_default`; `channel.update` with `is_default` needs the
  server-wide `channel.modify` (a channel admin may edit everything else of its channel).
- Changes of `needed_talk_power`, group talk power, channel groups or the tree (channel-admin
  rights are inherited) are followed by `client.updated` for the affected clients
  (`channel_group`, `talk_power`, `can_talk`).
- Tree errors (duplicate name, depth, moving into a subtree, deleting or password-protecting
  the default channel) are `bad_request`; unknown channels `not_found`.

---

## 5. Clients and presence

### 5.1 Client object

```json
{
  "client_id": 12,
  "uid": "Qm9...",
  "nickname": "Máté",
  "channel_id": 3,
  "server_group": "guest",
  "channel_group": "member",
  "talk_power": 10,
  "can_talk": true,
  "muted": false,
  "deafened": false,
  "speaking": false,
  "screen_sharing": false,
  "screen": { "simulcast": true, "width": 1920, "height": 1080, "fps": 30 },
  "camera_sharing": false,
  "camera": { "simulcast": true, "width": 1280, "height": 720, "fps": 30 },
  "away": false,
  "away_message": ""
}
```

- `talk_power` = max(server group talk power, channel group talk power) for the current
  channel.
- `can_talk` = `talk_power >= channel.needed_talk_power`. If false the server does
  **not forward** this client's audio and ignores its `voice.speaking`.
- `muted` = microphone muted by the user; `deafened` = output muted (implies muted).

### 5.2 Events

| Event | Payload |
|-------|---------|
| `client.joined` | `{ "client": Client }` — someone connected |
| `client.left` | `{ "client_id", "reason": "disconnect"\|"timeout"\|"kicked"\|"banned", "message"?: string, "by"?: client_id }` |
| `client.moved` | `{ "client_id", "from_channel_id", "to_channel_id", "reason": "join"\|"moved"\|"kicked_channel"\|"channel_deleted", "by"?: client_id }` |
| `client.updated` | `{ "client_id", ...changed fields of Client }` (partial) |
| `client.speaking` | `{ "client_id", "speaking": bool }` |
| `client.kicked_you` / ban notice | delivered as `error` events before close, see §9 |

`client.updated` is used for nickname, mute/deafen, away, group, talk power and `can_talk`
changes. `client.speaking` is separate because it is high frequency. Screen sharing
changes are announced by `screen.started` / `screen.stopped` (§8), cameras by
`camera.started` / `camera.stopped` (§8a); clients set `screen_sharing` / `screen` and
`camera_sharing` / `camera` from those. `screen` / `camera` are present only while active.

### 5.3 Requests

| Request | Payload | Notes |
|---------|---------|-------|
| `channel.join` | `{ channel_id, password? }` | Moves self. Errors: `bad_channel_password`, `channel_full`, `invalid_state` (already there). Permission `channel.join_ignore_password` bypasses password, `channel.join_ignore_limit` bypasses `max_clients`. |
| `client.update` | `{ nickname?, muted?, deafened?, away?, away_message? }` | Self only. |
| `voice.speaking` | `{ speaking: bool }` | Notification (no `id`). Sent on PTT press/release or VAD transitions. Server broadcasts `client.speaking` to all clients. Ignored when `muted` or `!can_talk`. Server resets to false when the client leaves the channel. |

---

## 6. Text chat

Each channel has one persistent chat log stored by the server.

### 6.1 Message object

```json
{
  "id": 1042,
  "channel_id": 3,
  "author_uid": "Qm9...",
  "author_nickname": "Máté",
  "text": "gg",
  "ts": 1766300000000
}
```

`author_nickname` is the nickname at send time. `text` is plain text (clients render URLs
as links; no HTML/markdown in v1), 1–`max_chat_length` chars after trimming. The server
normalises CRLF to LF and rejects (`bad_request`) invalid UTF-8, control characters other
than newline and tab, bidi override characters (U+202A–202E, U+2066–2069) and texts with
50 or more line breaks.

### 6.2 Visibility

A client can **read** a channel's chat (history + live messages) if the channel has no
password, or it has successfully joined that channel during this session, or it holds
`channel.join_ignore_password`. A client can **send** to a channel it can read.
`chat.send` / `chat.history` for a channel the client cannot read fail with
`no_permission` (`d.permission = "channel.join_ignore_password"`); clients show "join the
channel to read its chat".

### 6.3 Requests and events

| Message | Payload |
|---------|---------|
| `chat.send` (req) | `{ channel_id, text, client_nonce?: string }` → `ok { message_id }` |
| `chat.history` (req) | `{ channel_id, before_id?: int, limit?: int (1–100, default 50) }` → `ok { messages: [Message] (oldest first), has_more: bool }` |
| `chat.delete` (req) | `{ message_id }` — permission `chat.delete` |
| `chat.message` (event) | `{ message: Message, client_nonce?: string }` — to every client that can read the channel |
| `chat.deleted` (event) | `{ channel_id, message_id }` |

`client_nonce` (max 64 chars) is echoed back to the sender only, so it can replace its
optimistic local message. The sender receives `chat.message` before the `ok`.
`chat.send` is limited to 5 messages per 5 s (`rate_limited`, `d.retry_after_ms`); rejected
(invalid) messages do not count. `chat.delete` is allowed with `chat.delete` server-wide
or via the `channel_admin` channel group on the message's channel or an ancestor.

---

## 7. Voice and media (WebRTC SFU)

### 7.1 Model

- One `RTCPeerConnection` per client, to the server, created right after `welcome`
  and kept for the whole session.
- Audio: Opus, 48 kHz, stereo off, DTX and in-band FEC on. The client sends one audio
  track (its microphone). The server forwards it to every other client **in the same
  channel** (and only if `can_talk`).
- Screen share: one video track (VP8, simulcast where supported, §8).
- ICE: server is ICE-lite with one UDP port (mux); no TURN in v1.
  `iceTransportPolicy: "all"`, `bundlePolicy: "max-bundle"`, `rtcpMuxPolicy: "require"`.
- Server candidates (all in the SDP, the server does not trickle): one host candidate
  per local IPv4 address, plus the public IP (`network.public_ip`, or the router's WAN
  address learned via UPnP) appended as an additional host candidate.
- **Signaling address candidate:** after applying the server's first answer, the client
  adds one more remote candidate itself: the IP address its signaling connection
  actually reached, with port `ice.media_port`
  (`candidate:svsig 1 udp 1694498815 <ip> <media_port> typ host`), unless the SDP already
  contains it. This makes voice work whenever signaling works (manual port forwarding,
  DNS names, unknown public IP). IPv4 only.
- The server ignores mDNS (`.local`) client candidates; as an ICE-lite agent it learns
  client addresses from their connectivity checks.

### 7.2 Negotiation

Both sides can initiate an offer (the client adds/removes its own tracks, the server
adds/removes forwarded tracks). Glare is resolved with **perfect negotiation**: the
client is *polite* (rolls back its own offer on collision), the server is *impolite*.

| Message | Direction | Payload |
|---------|-----------|---------|
| `rtc.offer` | both | `{ "sdp": "...", "rev": int }` |
| `rtc.answer` | both | `{ "sdp": "...", "rev": int }` (rev of the offer it answers) |
| `rtc.candidate` | both | `{ "candidate": "...", "sdp_mid": "0", "sdp_mline_index": 0 }`, or `{ "candidate": null }` for end-of-candidates |

These are notifications (no `id`). `rev` is a per-sender monotonically increasing counter
used to drop stale answers.

Initial setup: after `welcome`, the client creates the PC, adds its microphone track
(`sendrecv` audio transceiver; if no mic is available, a `recvonly` transceiver) and sends
`rtc.offer`. The server answers and from then on adds forwarded tracks via its own offers.
The server never sends an offer before it has answered the client's first offer. A
transceiver freed by a removed track is reused for the next forwarded track, so a
receiver track can change owner: clients must map tracks by stream id on every
`ontrack`, not by transceiver.

### 7.3 Stream ↔ client mapping

Every track the server sends to a client uses **stream id** (msid) of the form

```
c<client_id>-<kind>        e.g.  c12-audio, c12-screen
```

The client derives owner and kind from `MediaStream.id` in `ontrack`. In addition the
server sends a `media.tracks` event after each renegotiation:

```json
{ "t": "media.tracks", "d": { "tracks": [
    { "stream_id": "c12-audio",  "client_id": 12, "kind": "audio"  },
    { "stream_id": "c15-screen", "client_id": 15, "kind": "screen" }
] } }
```

(full list of tracks currently forwarded to this client).

### 7.4 Channel changes

When a client changes channel the server removes forwarded audio tracks from the old
channel and adds the new channel's (one renegotiation), and stops forwarding the
client's own audio to its old peers. Screen shares the client was viewing in the old
channel are unsubscribed; its own screen share is stopped (`screen.stopped`).

### 7.5 Mute / talk power / PTT

- PTT / VAD: the client toggles `track.enabled` on its mic track and sends
  `voice.speaking`. (Disabled tracks send silence; Opus DTX keeps bandwidth ≈ 0.)
- Mute: same as PTT released + `client.update {muted:true}`. The server additionally
  drops RTP from muted clients.
- Deafen: the client mutes playback locally and sets `deafened: true`; the server stops
  forwarding audio *to* deafened clients (saves bandwidth).
- `can_talk == false`: the server drops the client's RTP.

---

## 8. Screen sharing

| Message | Kind | Payload |
|---------|------|---------|
| `screen.start` | req | `{ simulcast: bool, width, height, fps, stream_id? }` → `ok`. Permission `screen.share`. Then the client adds its video track and sends `rtc.offer`. Track encodings: rids `"h"` (full), `"m"` (½ scale), `"l"` (¼ scale) when `simulcast`. |
| `screen.stop` | req | `{}` — client also removes the track and renegotiates. |
| `screen.started` | event | `{ client_id, channel_id, simulcast, width, height, fps }` — to all clients (tree shows an icon). |
| `screen.stopped` | event | `{ client_id }` |
| `screen.subscribe` | req | `{ client_id, quality?: "high"\|"medium"\|"low"\|"auto" }` — must be in the same channel. Server adds the track (`c<id>-screen`) to the viewer's PC. |
| `screen.unsubscribe` | req | `{ client_id }` |
| `screen.quality` | req | `{ client_id, quality }` — switch simulcast layer without renegotiation. |
| `screen.keyframe` | notif | `{ client_id }` — viewer asks for a keyframe (server sends PLI upstream, throttled 1/s). |

Without simulcast, `quality` is ignored. `"auto"` (default) starts at `"high"`; the server
steps down one layer after 3 consecutive receiver reports with more than 8 % loss and
back up after 15 consecutive reports below 2 %.

Media details:

- Codec VP8 (payload type 96) with `nack`, `nack pli`, `ccm fir` and transport-cc. The
  sharer sends a `sendonly` video transceiver with simulcast encodings `l` (¼ scale),
  `m` (½), `h` (full), or a single encoding. A client keeps that transceiver for the whole
  session and restarts a share with `replaceTrack` (no renegotiation).
- Every viewer gets its own forwarded track `c<id>-screen` carrying exactly one layer.
  The server switches layers only on a VP8 keyframe of the new layer (it requests one
  with PLI) and rewrites sequence numbers and timestamps so the viewer sees one
  continuous stream. Viewer PLI/FIR is forwarded to the sharer (max 2/s per layer).
- `screen.subscribe` returns `not_found` if the client is not sharing (or is the caller)
  and `invalid_state` if the share is in another channel; `screen.quality` /
  `screen.unsubscribe` return `invalid_state` without a subscription. Sharing requires
  `screen.share` (server-wide or via a channel group). `screen.start` limits:
  width 1–7680, height 1–4320, fps 1–60.
- `screen.keyframe` notifications share the `rtc.*` rate limit.
- `stream_id` is the msid stream id of the sender's video track. With screen and camera
  both possible, the server uses it to tell which incoming video is which; a video whose
  stream id was never announced is treated as a screen (clients before 0.2).

## 8a. Camera

Cameras work exactly like screen shares, with the prefix `camera.` instead of `screen.`:
`camera.start` (permission `camera.share`, granted to every group by default),
`camera.stop`, `camera.subscribe`, `camera.unsubscribe`, `camera.quality`,
`camera.keyframe`, and the events `camera.started` / `camera.stopped`. Forwarded camera
tracks use the stream id `c<client_id>-camera`. A client may have one screen share and one
camera at the same time; the two are independent (separate subscriptions and qualities).
Clients send 720p simulcast (`l` ¼, `m` ½, `h` full).
- Subscriptions end without an event when the viewer changes channel; when the sharer
  changes channel or disconnects, `screen.stopped` is broadcast.

Only clients in the same channel as the sharer may subscribe. A client may share at most
one screen at a time.

---

## 9. Moderation and administration

### 9.1 Permission names

| Permission | Admin | Moderator | Guest |
|------------|:-----:|:---------:|:-----:|
| `channel.create` | ✔ | ✔ | |
| `channel.modify` | ✔ | ✔ | |
| `channel.delete` | ✔ | | |
| `channel.join_ignore_password` | ✔ | ✔ | |
| `channel.join_ignore_limit` | ✔ | ✔ | |
| `client.move` | ✔ | ✔ | |
| `client.kick_channel` | ✔ | ✔ | |
| `client.kick_server` | ✔ | ✔ | |
| `client.ban` | ✔ | ✔ | |
| `chat.delete` | ✔ | ✔ | |
| `screen.share` | ✔ | ✔ | ✔ |
| `group.assign` | ✔ | | |
| `group.modify` | ✔ | | |
| `privilege.create` | ✔ | | |
| `server.modify` | ✔ | | |

Default talk power: Admin 100, Moderator 75, Guest 10. Channel groups:
`channel_admin` (talk power 75; gets `channel.modify`, `client.kick_channel` and
`chat.delete` **within that channel and its subchannels**), `operator` (talk power 50),
`member` (0, default).

Moderators cannot kick/ban/move Admins (`no_permission`). Nobody can act on a client of
a strictly higher server group (Admin > Moderator > Guest).

### 9.2 Requests

| Request | Payload | Permission |
|---------|---------|------------|
| `client.move` | `{ client_id, channel_id }` (ignores channel password/limit) | `client.move` |
| `client.kick` | `{ client_id, scope: "channel"\|"server", reason? }` — channel kick moves to default channel | `client.kick_channel` / `client.kick_server` |
| `ban.add` | `{ client_id? , uid?, ip?: bool, reason?, duration_s?: int (0 = permanent) }` — bans the identity and optionally the IP of a connected client; disconnects matching clients | `client.ban` |
| `ban.list` | `{}` → `ok { bans: [ { id, uid?, ip?, nickname?, reason, created_at, expires_at?, by_uid } ] }` | `client.ban` |
| `ban.remove` | `{ ban_id }` | `client.ban` |
| `group.assign` | `{ uid, server_group }` | `group.assign` |
| `group.list_members` | `{ server_group }` → `ok { members: [ { uid, last_nickname } ] }` | `group.assign` |
| `group.update` | `{ group_id, talk_power }` | `group.modify` |
| `channel_group.assign` | `{ uid, channel_id, channel_group }` | `group.assign`, or `channel_admin` of that channel |
| `privilege.create` | `{ server_group, uses?: int (default 1) }` → `ok { token }` | `privilege.create` |
| `privilege.redeem` | `{ token }` → `ok { server_group }` | anyone |
| `server.update` | `{ name?, welcome_message?, password? ("" = none), max_clients? }` | `server.modify` |

Events:

| Event | Payload |
|-------|---------|
| `server.updated` | `{ name, welcome_message, max_clients }` |
| `permissions.updated` | `{ permissions: [string] }` — sent to an individual client when its effective permissions change |
| `groups.updated` | `{ server_groups: [ {id, name, talk_power} ] }` |

Server groups are stored per `uid` and survive reconnects. The **first-start admin
token** (printed to console and written to `admin-token.txt`) is a privilege token for
`admin` with one use.

Rules and details:

- Moderation targets another connected client; acting on yourself is `bad_request`, on a
  strictly higher server group `no_permission`.
- `client.kick` `scope: "channel"` needs `client.kick_channel` server-wide or as channel admin
  of the target's channel; the target must not already be in the default channel
  (`invalid_state`). With a reason the target also receives
  `{ "t": "notice", "d": { "kind": "kicked_channel", "by", "message" } }`.
- `ban.add`: `ip: true` requires `client_id` (the IP of that connection); an offline ban uses
  `uid` (must be a known identity). Every matching connected client the caller may act on
  is disconnected (`disconnect` + close 4002, others see `client.left` with
  `reason: "banned"`, `by`, `message`). `duration_s` max 10 years; `ban.list` drops expired
  bans. Reason max 200 characters.
- `group.assign`: you cannot change your own group, assign a group above your own, or
  change someone in a higher group. Takes effect immediately for connected sessions of that
  uid (`client.updated`, `permissions.updated`).
- `channel_group.assign`: holders of `group.assign` may set any channel group; a channel
  admin of the channel (or an ancestor) may set `operator` / `member` but not touch
  channel admins. `member` removes the assignment.
- `privilege.create`: `uses` 1–1000 (default 1); the token is returned only once.
- `server.update` is persisted to `squadvoice.toml`; a new password applies to new
  connections only. Limits: name 1–64, welcome message ≤ 1000, max_clients 1–1024.

### 9.3 Disconnect notices

Before the server closes a client connection for moderation it sends an event

```json
{ "t": "disconnect", "d": { "reason": "kicked"|"banned"|"server_shutdown", "message": "..." , "expires_at": null } }
```

then closes with WebSocket code 4000 (kicked), 4002 (banned) or 1001 (shutdown).
Other clients receive `client.left` with the same reason.

---

## 10. WebSocket close codes

| Code | Meaning |
|------|---------|
| 1000 | Normal (client disconnect) |
| 1001 | Server shutting down |
| 1009 | Frame too large |
| 4000 | Kicked |
| 4001 | Handshake failed (see preceding `error`) |
| 4002 | Banned |
| 4003 | Protocol error / too many invalid messages |
| 4004 | Timeout |
| 4005 | Same identity connected again (old connection replaced) — only when `allow_duplicate_identity = false` |

---

## 11. Extension points (not in v1)

- **File upload**: `file.*` messages over a separate HTTPS endpoint on the signaling port.
- **Bots / web client**: same protocol; a web client connects with a CA-signed cert.
- New permissions are additive strings; clients treat unknown permissions as opaque.
- Custom server groups: `group.create/delete`; `group_id` will then be arbitrary strings.

Protocol version bumps only for breaking changes; additive fields/messages don't bump it.
