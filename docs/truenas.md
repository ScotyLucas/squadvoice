# SquadVoice server on TrueNAS SCALE

For TrueNAS SCALE **24.10 (Electric Eel) or newer**, where apps run on Docker. The
server image is published at:

```
ghcr.io/scotylucas/squadvoice-server:latest
```

(built by GitHub Actions from `server/Dockerfile` on every push to `main`).

## 1. Storage for the data

Config (`squadvoice.toml`), database, certificate, admin token and logs are stored in
the container's `/data`. Either:

- let TrueNAS create it: Storage type **ixVolume** (simplest), or
- use your own dataset (easier to browse and snapshot): **Datasets → Add Dataset**, e.g.
  `tank/apps/squadvoice`, preset **Apps**, and Storage type **Host Path**.

The container starts as root only to give `/data` to the unprivileged user 568 (`apps`)
and then runs the server as that user, so the folder's owner doesn't matter.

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
| Security Context | Custom User | leave **disabled** (the image switches to uid 568 itself) |
| Network Configuration | Host Network | **enabled** (no port forwards are needed then) |
| Storage Configuration | Add → Type | ixVolume (dataset name e.g. `data`) **or** Host Path |
| | Mount Path | `/data` |
| | Host Path (Host Path only) | `/mnt/tank/apps/squadvoice` (your dataset) |

Leave everything else at its default and click **Install**.

Alternatively: **Apps → Discover Apps → ⋮ → Install via YAML**, name `squadvoice`,
and paste [`deploy/truenas/squadvoice.yaml`](../deploy/truenas/squadvoice.yaml)
(adjust the host path).

## 3. First start

Open **Apps → squadvoice → Logs** (or `logs/` in the data folder). It shows:

- the **certificate fingerprint**, which clients ask you to confirm on first connect,
- the one-time **admin token**, also stored in `admin-token.txt` in the dataset.

Connect from the SquadVoice app to the NAS's LAN address (e.g. `192.168.1.50`, port 9988
is the default) and redeem the token with **Use privilege token**.

## 4. Ports, internet access

With host networking the server listens directly on the NAS: **TCP 9988** and
**UDP 9988**. They don't collide with the TrueNAS web UI (80/443). If another app uses
them, change `signaling_port` / `media_port` in `squadvoice.toml` in the dataset and
restart the app.

For players outside your network, forward port 9988 (TCP and UDP) on your router to the
NAS. The server also tries UPnP and logs the result. See [hosting.md](hosting.md) for
UPnP, double NAT and CGNAT.

## 5. Updating, stopping

- **Update:** Apps → squadvoice → **Update** (or Edit → Save). With "Always pull" the
  newest `latest` image is downloaded. Data stays in the dataset.
- Stopping the app stops the server gracefully (clients are notified, UPnP mappings are
  removed).
- **New admin token** (if nobody is admin anymore): Apps → squadvoice → Shell, then
  `su-exec 568:568 squadvoice-server new-admin-token -config /data/squadvoice.toml`.

## Troubleshooting

- **The app keeps restarting / doesn't start:** check **Logs**. An
  `error: /data is not writable` line means *Custom User* is enabled while the folder
  belongs to another user: disable Custom User (recommended) or give the dataset to
  `apps` (568).
- Images older than the entrypoint change ran as uid 568 directly and failed with
  `permission denied` on ixVolume storage. **Update** the app to get the current image.

## Without host networking

If you prefer a bridged network: disable Host Network, add port forwards **9988 TCP**
and **9988 UDP** (same numbers inside and outside), and set `upnp = false` in
`squadvoice.toml`. Voice still works because clients also send media to the address
they connected to.
