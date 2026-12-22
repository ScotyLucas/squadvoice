# Hosting a SquadVoice server

The server is a single executable with no runtime dependencies. It runs on Linux
(amd64, arm64), Windows Server and an ordinary Windows desktop PC.

| File | Platform |
|------|----------|
| `squadvoice-server-windows-amd64.exe` | Windows 10/11, Windows Server 2016+ |
| `squadvoice-server-linux-amd64` | 64-bit Linux (x86-64) |
| `squadvoice-server-linux-arm64` | 64-bit ARM Linux (Raspberry Pi 4/5 with a 64-bit OS, ARM VPS) |

## 1. Ports

| Port | Protocol | Used for | Configurable as |
|------|----------|----------|-----------------|
| **9988** | **TCP** | Signaling: login, channel tree, chat (TLS WebSocket) | `network.signaling_port` |
| **9988** | **UDP** | All voice and screen sharing (WebRTC, one port for everyone) | `network.media_port` |

Both ports must be reachable from the clients. If people connect from outside your
network, forward **both** on your router to the server machine (same port numbers),
and allow both in the server's firewall.

By default both use the number **9988**: TCP and UDP ports are separate, so one number
is enough to remember, forward and allow (for both protocols).

The client connects to `address:9988`. Media then flows over UDP 9988 to the same
address, so if signaling works but voice shows "Voice connection failed", the UDP port is
the problem.

## 2. First start

Put the executable in its own folder and run it. On the first start it creates, next to
the executable:

| File | Content |
|------|---------|
| `squadvoice.toml` | Configuration (see §6) |
| `squadvoice.db` | Database: channels, chat history, identities, groups, bans |
| `squadvoice-cert.pem`, `squadvoice-key.pem` | Self-signed TLS certificate (10 years) |
| `admin-token.txt` | One-time admin token (deleted once redeemed) |
| `logs/squadvoice-server.log` | Rotating JSON log |

The console shows:

- **Certificate fingerprint.** On the first connection, a client shows the server's
  fingerprint and asks the user to trust it (like SSH or TeamSpeak). Users should compare
  it with this value. If the certificate files are deleted, a new certificate is created,
  and every client then gets a prominent "certificate changed" warning.
- **Admin token.** Connect with the client and use **Use privilege token** with this
  token to become Server Admin. It works once. Further admins and moderators can be made
  from the client (right-click a user, or Server administration → Privilege tokens).
- **Addresses** of the machine, and the result of the UPnP attempt (§4).

Keep the folder backed up: `squadvoice.db` and the two `.pem` files are the server's
identity and state. Copy them while the server is stopped.

## 3. Running permanently

### Windows (desktop or Server)

Open **PowerShell or Command Prompt as administrator** in the server folder:

```powershell
.\squadvoice-server-windows-amd64.exe install
```

This registers the Windows service **"SquadVoice Server"** (automatic start, delayed
until the network is up, restarted on failure). It also adds Windows Firewall rules for TCP 9988 and
UDP 9988, limited to this executable, and starts the service. It keeps using the
`squadvoice.toml` next to the executable, or the one given with `-config`.

```powershell
.\squadvoice-server-windows-amd64.exe status
.\squadvoice-server-windows-amd64.exe stop | start | restart
.\squadvoice-server-windows-amd64.exe uninstall     # data files are kept
```

The service also appears in `services.msc`. Under the service there is no console; read
`logs\squadvoice-server.log`.

**Console mode** (just double-click the `.exe`, or run it without arguments) is fine for
a gaming evening. Close the window or press Ctrl+C to stop. The first time, Windows asks
whether to allow network access. Allow it for **private** networks (and public ones too, if the
server should be reachable from the internet). If you clicked "Cancel", either run
`add-firewall-rule` as administrator, or allow the ports manually:

```powershell
.\squadvoice-server-windows-amd64.exe add-firewall-rule      # as administrator
# or by hand:
netsh advfirewall firewall add rule name="SquadVoice Server" dir=in action=allow protocol=TCP localport=9988
netsh advfirewall firewall add rule name="SquadVoice Server" dir=in action=allow protocol=UDP localport=9988
```

`remove-firewall-rule` deletes the rules again (`uninstall` does it too, unless you pass `-no-firewall`).

### Linux (systemd)

```bash
sudo mkdir -p /opt/squadvoice
sudo cp squadvoice-server-linux-amd64 /opt/squadvoice/squadvoice-server
sudo chmod +x /opt/squadvoice/squadvoice-server

# Optional but recommended: run as an unprivileged user
sudo useradd --system --home /opt/squadvoice --shell /usr/sbin/nologin squadvoice
sudo chown -R squadvoice: /opt/squadvoice

sudo /opt/squadvoice/squadvoice-server install -user squadvoice
```

`install` writes `/etc/systemd/system/squadvoice-server.service`, enables and starts it.
It also opens the ports in **ufw** or **firewalld** if one of them is active (otherwise
it prints the iptables commands). Without `-user` the service runs as root. The ports are
above 1024, so no root is needed.

```bash
sudo systemctl status squadvoice-server
journalctl -u squadvoice-server -f            # console output (incl. fingerprint & token)
sudo /opt/squadvoice/squadvoice-server stop|start|restart|status
sudo /opt/squadvoice/squadvoice-server uninstall
```

The data files are created in `/opt/squadvoice` (next to the binary), so the service
user must be able to write there.

### Docker (any Linux, TrueNAS SCALE)

A ready image is published at `ghcr.io/scotylucas/squadvoice-server` (`latest`, or a
version tag). Data lives in `/data`. The container gives that folder to uid/gid 568
(override with `PUID` / `PGID`) and runs the server as that user.

```bash
docker run -d --name squadvoice --restart unless-stopped --network host \
  -e TZ=Europe/Budapest -v /srv/squadvoice:/data ghcr.io/scotylucas/squadvoice-server:latest
docker logs -f squadvoice          # fingerprint and admin token
```

Use **host networking** (WebRTC media and UPnP need the host's real addresses). With
port mapping instead (`-p 9988:9988/tcp -p 9988:9988/udp`, same numbers inside and
outside), set `upnp = false` in `squadvoice.toml`. Voice still works because clients
also send media to the address they connected to. A Compose file that builds the image
locally is in [`deploy/docker/compose.yaml`](../deploy/docker/compose.yaml). For
TrueNAS SCALE step by step, see [truenas.md](truenas.md).

## 4. Reaching the server from the internet

### Router port forwarding

Forward port **9988 for both TCP and UDP** to the LAN address of the server machine. Use the
same external and internal port numbers. Give the server machine a fixed LAN address (DHCP
reservation in the router), otherwise the forwarding breaks when its address changes.

Others connect to your **public IP** or a DNS name pointing to it (a dynamic DNS service
helps if your public IP changes).

### UPnP

With `network.upnp = true` (default) the server asks the router to forward both ports
automatically and removes the mapping on shutdown. The log says clearly what happened:

- `UPnP port mapping OK: others on the internet connect to 203.0.113.7:9988`. Done.
- `UPnP port mapping FAILED`. UPnP is disabled on the router (common), or there is no
  router answering. Forward the ports manually.
- `UPnP mapped the ports, but the router's WAN address is not public (double NAT?)`.
  Your router sits behind another router (for example the ISP's modem in router mode). The
  outer device also needs port forwarding to your router, or should be switched to bridge
  mode.
- `... behind carrier-grade NAT (CGNAT)`: see below.

### CGNAT (carrier-grade NAT)

Many mobile, fixed-wireless and some fibre/cable providers do not give you a public IPv4
address. Your router's WAN address is then in `100.64.0.0/10` or another private range,
and **nobody on the internet can connect to a server at your home**, port forwarding or
not. SquadVoice v1 has no relay (TURN) server. Options:

- Ask your ISP for a public IPv4 address (often free or a small fee; ask for
  "public IP" or "turn off CGNAT").
- Run the server on a cheap VPS / cloud VM instead (the Linux build needs very little:
  1 vCPU and 512 MB RAM are plenty for a squad). Bandwidth is the real cost: every
  voice stream is forwarded to everyone in the channel (≈ 40–70 kbit/s per listener and speaker),
  and screen sharing ≈ 0.3–4 Mbit/s per viewer depending on quality.
- Use a VPN/overlay network (e.g. WireGuard, Tailscale, ZeroTier) that all players join,
  and connect to the server's VPN address.

### Relay: hosting behind CGNAT / double NAT

If your server can't be reached from the internet (CGNAT, double NAT, no port forwarding
possible), let it **connect out** to a SquadVoice **relay** on any machine with a public
IP, e.g. a small VPS (the cheapest tier is enough for a squad; check the traffic
allowance: all voice and video passes through it). Players connect to the relay; the
relay forwards everything through a tunnel that your home server opens.

- Signaling stays end-to-end encrypted between the players and your home server (the
  relay forwards the TLS bytes and can't read them; players pin your server's
  certificate as usual). Media stays DTLS-SRTP encrypted.
- Players on your LAN can still connect to the home server directly.

**1. On the public machine** (same program, `relay` command):

```bash
# binary
./squadvoice-server-linux-amd64 relay              # ports: 9988 TCP+UDP (players), 9989 TCP (home server)
# or Docker (data folder keeps the relay's key)
docker run -d --name squadvoice-relay --restart unless-stopped --network host \
  -v /srv/squadvoice-relay:/data ghcr.io/scotylucas/squadvoice-server:latest relay
docker logs squadvoice-relay
```

Open **9988 TCP + UDP** and **9989 TCP** in the machine's firewall / cloud security group
(`-relay-port` and `-control-port` change them). The relay prints a block like this:

```toml
[relay]
  address = "<this host>:9989"
  key = "svr1:...:..."
```

**2. On the home server**, add that block to `squadvoice.toml` (with the relay's public IP
or DNS name as `<this host>`) and restart. The log shows
`relay active: players can connect to <relay>:9988`. The connection is re-established
automatically after interruptions.

**3. Players** connect to the relay's address (`relay-host` or `relay-host:9988`). On first
connect they confirm your **home server's** certificate fingerprint, as usual.

The key both authenticates your server to the relay and pins the relay's certificate;
keep it secret. A relay serves one home server.

### Public IP and voice

The server tells clients which addresses to send media to: its local addresses, plus a
public address if it knows one (`network.public_ip`, or the router's WAN IP reported via
UPnP). Clients also always try the address they connected to for signaling. So with
port forwarding, voice works without further settings. Set `network.public_ip`
explicitly only if the server's public address differs from the one people connect to
(unusual NAT setups).

## 5. Same network, other PCs

Clients on the LAN connect to the server machine's LAN address (shown at startup, e.g.
`192.168.1.20`). Only the server machine's firewall matters (see §3). On the server PC
itself, `127.0.0.1` works.

## 6. Configuration (`squadvoice.toml`)

Edit while the server is stopped (or restart it afterwards). The server name, welcome message,
password and max. clients can also be changed from the client (Server administration).
Those changes are written back to this file.

```toml
[server]
  name = "SquadVoice Server"
  welcome_message = "Welcome to SquadVoice!"
  password = ""                    # server password, empty = none
  max_clients = 64
  allow_duplicate_identity = true  # same identity may connect twice (two windows)
  data_dir = ""                    # empty = folder of this file

[network]
  bind_address = ""                # listen address, empty = all interfaces
  signaling_port = 9988            # TCP
  media_port = 9988                # UDP
  public_ip = ""                   # advertise this public IPv4 for media (normally empty)
  upnp = true                      # try to forward the ports on the router

[tls]
  cert_file = "squadvoice-cert.pem"   # your own certificate/key may be used instead
  key_file = "squadvoice-key.pem"

[log]
  level = "info"                   # debug | info | warn | error
  file = "logs/squadvoice-server.log"
  max_size_mb = 10
  max_backups = 5
  max_age_days = 30
```

## 7. Troubleshooting

| Symptom | Likely cause |
|---------|--------------|
| Client: "Could not connect: connection timed out" | TCP 9988 not reachable: firewall on the server, missing port forwarding, wrong address, CGNAT. |
| Connects, but "Voice connection failed (is the UDP port reachable?)" | UDP 9988 blocked or not forwarded. Check firewall rules for **UDP**. |
| "WARNING: server certificate changed" | The `.pem` files were replaced or deleted, or someone intercepts the connection. Only accept if you know why. |
| Wrong server password / banned | Shown by the client; bans can be lifted under Server administration → Bans. |
| Lost the admin token / nobody is admin | `squadvoice-server new-admin-token` creates a new one-time token (also while the server runs) and prints it. |
| `listen on UDP …: bind: address already in use` | Another program (or a second server instance) uses the port. Change `media_port` / `signaling_port`. |

Logs: console output, `logs/squadvoice-server.log` (JSON lines), and on Linux also
`journalctl -u squadvoice-server`. Set `log.level = "debug"` for WebRTC details.
