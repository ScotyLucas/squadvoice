# SquadVoice server on TrueNAS SCALE

For TrueNAS SCALE **24.10 (Electric Eel) or newer**, where apps run on Docker. The
server image is published at:

```
ghcr.io/scotylucas/squadvoice-server:latest
```

(built by GitHub Actions from `server/Dockerfile` on every push to `main`).

## 1. Dataset for the data

1. **Datasets → Add Dataset** under your pool, e.g. `tank/apps/squadvoice`.
   Dataset preset: **Apps**.
2. Make sure the **apps** user (uid 568) may write it: **Edit Permissions**, owner user
   and group `apps`, apply. With the "Apps" preset this is usually already the case.

Config (`squadvoice.toml`), database, certificate, admin token and logs are stored here.
Back up this dataset (snapshots) to keep channels, chat history and the certificate.

## 2. Install the app

**Apps → Discover Apps → Custom App** and fill in:

| Section | Field | Value |
|---------|-------|-------|
| Application Name | Name | `squadvoice` |
| Image Configuration | Repository | `ghcr.io/scotylucas/squadvoice-server` |
| | Tag | `latest` |
| | Pull Policy | Always pull an image even if it is present on the host (to get updates) |
| Container Configuration | Timezone | `Europe/Budapest` |
| | Restart Policy | Unless Stopped |
| Security Context | Custom User | enabled, User ID `568`, Group ID `568` |
| Network Configuration | Host Network | **enabled** (no port forwards are needed then) |
| Storage Configuration | Add → Type | Host Path |
| | Mount Path | `/data` |
| | Host Path | `/mnt/tank/apps/squadvoice` (your dataset) |

Leave everything else at its default and click **Install**.

Alternatively: **Apps → Discover Apps → ⋮ → Install via YAML**, name `squadvoice`,
and paste [`deploy/truenas/squadvoice.yaml`](../deploy/truenas/squadvoice.yaml)
(adjust the host path).

## 3. First start

Open **Apps → squadvoice → Logs** (or `squadvoice.log`/`logs/` in the dataset). It shows:

- the **certificate fingerprint**, which clients ask you to confirm on first connect,
- the one-time **admin token**, also stored in `admin-token.txt` in the dataset.

Connect from the SquadVoice app to the NAS's LAN address (e.g. `192.168.1.50`, port 9988
is the default) and redeem the token with **Use privilege token**.

## 4. Ports, internet access

With host networking the server listens directly on the NAS: **TCP 9988** and
**UDP 9987**. They don't collide with the TrueNAS web UI (80/443). If another app uses
them, change `signaling_port` / `media_port` in `squadvoice.toml` in the dataset and
restart the app.

For players outside your network, forward TCP 9988 and UDP 9987 on your router to the
NAS. The server also tries UPnP and logs the result. See [hosting.md](hosting.md) for
UPnP, double NAT and CGNAT.

## 5. Updating, stopping

- **Update:** Apps → squadvoice → **Update** (or Edit → Save). With "Always pull" the
  newest `latest` image is downloaded. Data stays in the dataset.
- Stopping the app stops the server gracefully (clients are notified, UPnP mappings are
  removed).
- **New admin token** (if nobody is admin anymore): Apps → squadvoice → Shell, then
  `squadvoice-server new-admin-token -config /data/squadvoice.toml`.

## Without host networking

If you prefer a bridged network: disable Host Network, add port forwards **9988 TCP**
and **9987 UDP** (same numbers inside and outside), and set `upnp = false` in
`squadvoice.toml`. Voice still works because clients also send media to the address
they connected to.
