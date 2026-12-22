# SquadVoice

Self-hosted voice chat for your squad: a TeamSpeak-style channel tree with live presence,
plus modern features like screen sharing and persistent per-channel text chat. There are
no central accounts. You run the server, and your identity is a key pair on your own
computer.

- **Server:** one downloadable executable for Linux (amd64/arm64), Windows Server and
  Windows desktop. Go, pure-Go SQLite, Pion WebRTC SFU. One port number: 9988 (TCP and UDP).
- **Client:** desktop app for Windows (Tauri v2 + React). Hungarian and English UI.

## Features

- Channel tree with subchannels and live presence. Double-click a channel to join it, and
  joining a channel puts you in its voice.
- Voice: Opus, voice activation with an adjustable threshold, or global push-to-talk (works
  in the background). Mute, deafen, speaking indicator, input/output device selection,
  echo cancellation and noise suppression.
- Text chat per channel with history stored on the server, unread badges and links.
- Screen sharing and cameras inside a channel. Both use simulcast (full/½/¼), so each viewer
  picks a quality (or "auto"), with a fullscreen viewer.
- Per-speaker volume and "mute for me" (right-click a user), saved per identity.
- Relay mode for servers behind CGNAT / double NAT: a small public machine forwards
  everything through a tunnel your server opens (end-to-end encryption is kept).
- The app updates itself: new versions are offered in the app and installed with one click.
- Administration: create, edit, move and delete channels, channel passwords, talk power, kick
  (channel/server), timed or permanent bans (optionally by IP), server groups (Admin,
  Moderator, Guest), channel groups (Channel admin, Operator, Member), privilege tokens,
  and server settings from the client.
- Security: TLS with trust-on-first-use certificate pinning (the client remembers the
  server's fingerprint and warns if it changes). Logins use an Ed25519 challenge–response
  bound to the pinned certificate. An optional server password and per-channel passwords
  (bcrypt) are available.

## Quick start (hosting)

1. Download `squadvoice-server-windows-amd64.exe` (or the Linux build) into its own folder.
2. Run it. It creates `squadvoice.toml`, a certificate, the database, and prints the
   **certificate fingerprint** and a one-time **admin token**.
3. Players install the SquadVoice app, connect to your address (`host` or `host:9988`),
   check the fingerprint, and trust it. Redeem the admin token with **Use privilege token**.
4. For people outside your network, forward port **9988 (TCP and UDP)** on your router (the
   server also tries UPnP and logs whether it worked), and allow both in the firewall.

To keep it running in the background, install it as a service:
`squadvoice-server install` (Windows: in an administrator terminal; Linux: with sudo).
Or run the Docker image `ghcr.io/scotylucas/squadvoice-server:latest`
(TrueNAS SCALE guide: [docs/truenas.md](docs/truenas.md)).

Everything about ports, firewalls, services, UPnP, double NAT and **CGNAT** is in
**[docs/hosting.md](docs/hosting.md)**.

### Server commands

```
squadvoice-server                       run in the console (Ctrl+C to stop)
squadvoice-server install               install + start as a service (Windows service
                                        "SquadVoice Server" / systemd squadvoice-server.service)
squadvoice-server uninstall             remove the service (data is kept)
squadvoice-server start|stop|restart|status
squadvoice-server add-firewall-rule     open port 9988 TCP + UDP (netsh, ufw or firewalld)
squadvoice-server remove-firewall-rule
squadvoice-server new-admin-token       issue a new one-time admin token
squadvoice-server relay                 run as a relay on a public host (see docs/hosting.md)
squadvoice-server version
  -config <path>     use another squadvoice.toml (default: next to the executable)
  -user <name>       Linux install: run the service as this user
  -no-firewall       install/uninstall: leave the firewall alone
```

## Repository layout

```
server/        Go module squadvoice/server (the server only)
  cmd/squadvoice-server   entry point: flags, service install/uninstall, firewall
  internal/config         squadvoice.toml (created with defaults)
  internal/store          SQLite (modernc.org/sqlite, no cgo), migrations
  internal/auth           identities, TLS certificate, admin/privilege tokens
  internal/channels       channel tree, ordering, presence
  internal/permissions    server groups, channel groups, talk power
  internal/chat           chat message rules
  internal/signaling      WebSocket JSON API (the protocol hub)
  internal/sfu            WebRTC SFU (Pion): audio routing, simulcast screen forwarding
  internal/netutil        UPnP port mapping, address helpers
client/        desktop app: Tauri v2 + React + Vite, plain JavaScript
  src/components          ChannelTree, ChatPanel, VoiceControls, ScreenShare, dialogs, ...
  src/lib                 signaling, session state, voice/WebRTC, audio, identity, hotkeys
  src/i18n                hu.json, en.json
  src-tauri               Rust shell: pinned TLS WebSocket, app data, tray, global shortcut
docs/
  protocol.md             the protocol: the only thing client and server share
  hosting.md              running the server
  truenas.md              running the server on TrueNAS SCALE (Docker)
deploy/
  truenas/squadvoice.yaml TrueNAS "Install via YAML" app definition
  docker/compose.yaml     Docker Compose (builds the image locally)
.github/workflows/        builds and publishes the server image to ghcr.io
```

Client and server never import each other's code; they only share
[docs/protocol.md](docs/protocol.md).

## Building

### Server

Requirements: Go 1.27.5 or newer (see `go.mod`); no C compiler is needed (`CGO_ENABLED=0`).

```bash
cd server
make                    # all targets -> dist/squadvoice-server-<os>-<arch>[.exe]
make windows-amd64      # or linux-amd64 / linux-arm64
make docker             # local Docker image squadvoice-server:<version>
make test vet
```

Without `make` (e.g. plain Windows), the Makefile's commands work directly:

```powershell
cd server
$env:CGO_ENABLED=0; $env:GOOS="linux"; $env:GOARCH="amd64"
go build -trimpath -ldflags "-s -w -X main.Version=0.1.0" -o dist/squadvoice-server-linux-amd64 ./cmd/squadvoice-server
```

### Client

Requirements: Node.js 22+, Rust (rustup), on Windows the MSVC Build Tools and WebView2
(preinstalled on Windows 10/11).

```bash
cd client
npm install
npm run tauri build            # installer (NSIS) + exe in src-tauri/target/release/
npx tauri build --no-bundle    # only the exe: src-tauri/target/release/squadvoice.exe
```

The Rust release build needs a few GB of RAM; on smaller machines use
`CARGO_BUILD_JOBS=2`.

**Development:** `npm run tauri dev` runs the app with hot reload. `npm run dev` alone
serves the UI in a browser. That mode uses an *insecure* WebSocket fallback without
certificate pinning (accept the certificate by opening `https://host:9988/` first). The
fallback exists only in development builds: it is excluded at compile time and is not
part of release builds.

## Status and limits (v0.1)

- Servers behind CGNAT need a relay on a machine with a public IP (see the hosting guide).
- Screen sharing without system audio. One video is watched at a time, in the main window
  (fullscreen available).
- Out of scope for now, with extension points in the protocol: file upload, bots and a web
  client.
- The global push-to-talk key is reserved while connected (other apps don't receive it),
  so choose a key you don't type with.

## Releasing

Publishing a GitHub release with a tag `vX.Y.Z` runs `.github/workflows/release.yml`: it
builds the Windows client (signed for the in-app updater, plus `latest.json`) and the
server binaries and attaches them to the release; `docker.yml` publishes the image. Bump
the version in `client/package.json`, `client/src-tauri/tauri.conf.json`,
`client/src-tauri/Cargo.toml` and `client/src/lib/platform.js` first.

The updater signing key is a repository secret (`TAURI_SIGNING_PRIVATE_KEY`,
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD`); its public half is in `tauri.conf.json`. Keep a
backup of the private key: without it, installed clients can't receive updates.

## License

Not specified yet.
