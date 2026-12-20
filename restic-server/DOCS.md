# Restic Server

Destination for encrypted [restic](https://restic.net) backups of a remote host
(e.g. the VPS `nidorino`), running on your Home Assistant hardware. It runs the
upstream [`rest-server`](https://github.com/restic/rest-server) in
**append-only** mode with **private repositories** (one repository per user),
and prunes old snapshots locally with the bundled `restic` binary.

## Network model (read this first)

The addon uses **`host_network: true`** and binds rest-server to **one address**
(`listen_address`, default `100.80.170.59`, the Pi's tailnet IP) instead of
`0.0.0.0`.

Why: Home Assistant's `ports:` mapping always publishes on all host interfaces
(`0.0.0.0`), so the service would be reachable from the whole LAN and cannot be
restricted to the tailnet. Binding to the tailnet address inside the host
network namespace exposes the port **only on the `tailscale0` interface**.

- **Exposed on the LAN:** nothing. The port is not bound on the LAN address.
- Wildcard addresses (`0.0.0.0`, `::`) are refused at startup.
- The Tailscale addon (or the host's Tailscale) must be up so the address
  exists. If it is not yet, the addon logs the problem and retries with backoff.
- Traffic on the tailnet is already end-to-end encrypted by WireGuard, so the
  REST server speaks plain HTTP. In addition, restic encrypts all data
  client-side before upload, so the Pi never sees plaintext.
- Trade-offs of host networking: the container shares the host network stack
  (the port must be free on the host), and Home Assistant's **watchdog cannot be
  used** (the Supervisor probes the host's address, not the tailnet one). Instead
  `run.sh` restarts rest-server itself if it exits.

## Options

| Option | Description | Default |
|--------|-------------|---------|
| `listen_address` | IPv4 to bind (tailnet IP). Wildcards refused | `100.80.170.59` |
| `port` | TCP port | `8000` |
| `username` | REST user; its repository is `/share/restic/<username>` | `nidorino` |
| `password` | REST password (htpasswd, bcrypt, max 72 bytes). **Required**: the addon refuses to start if empty | — |
| `repository_password` | restic repository password (the client's `RESTIC_PASSWORD`). Needed only for the local prune/check job; empty disables it with a warning | — |
| `prune_enabled` | Enable the scheduled prune/check | `true` |
| `prune_time` | Daily time `HH:MM` for the prune | `04:30` |
| `timezone` | IANA timezone for the schedule | `Europe/Rome` |

No secret is stored in the repository: both passwords are set in the addon
configuration (password-typed fields) and never appear in logs or command lines
(the REST password goes to `htpasswd` on stdin; restic reads the repository
password from a root-only file via `RESTIC_PASSWORD_FILE`).

## Data

Everything is stored under `/share/restic` (`share` map, read-write). With
`--private-repos`, user `nidorino` can only access `/nidorino/`, which is the
directory `/share/restic/nidorino`. The htpasswd file is regenerated at every
start in `/data` (not in the share).

Plan disk space: the Pi disk is about 1.8 TB with roughly 795 GB free. restic
deduplicates, and the prune keeps 7 daily, 4 weekly and 6 monthly snapshots.

## Append-only and pruning

Append-only means the client can add data but cannot delete or overwrite it, so
a compromised VPS cannot destroy its own backups. The side effect is that the
client cannot run `forget --prune` either. The addon does that **locally on the
Pi**, writing directly to the filesystem (not through rest-server):

- Every day at `prune_time`:
  `restic forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune`
- Every Sunday right after the prune: `restic check`

Both run on `/share/restic/<username>`. If the repository does not exist yet
the job logs a warning and skips. Client backups running during the prune
window can hit a repository lock; schedule client backups away from `prune_time`.

> The prune job's snapshots grouping is restic's default (host + paths). Do not
> run `forget` from the client: it will get `403 Forbidden`, by design.

## Client setup (restic on the VPS)

Use the REST user and password through environment variables, not in the URL:

```bash
export RESTIC_REPOSITORY="rest:http://100.80.170.59:8000/nidorino/"
export RESTIC_REST_USERNAME="nidorino"
export RESTIC_REST_PASSWORD="<REST password from the addon options>"
export RESTIC_PASSWORD_FILE=/root/.restic-password   # the repository password, chmod 600

restic init
restic backup /etc /home /var/www
restic snapshots
```

The repository password (`RESTIC_PASSWORD_FILE`) is different from the REST
password; set the same repository password in the addon's `repository_password`
so the Pi can prune. Keep a copy of it offline: lost password means lost data.

## Troubleshooting

- *"The 'password' option is empty"*: set `password` and restart.
- *rest-server exited ... cannot be bound*: the tailnet IP is not present on the
  host yet or `listen_address` is wrong. Check Tailscale.
- *401 Unauthorized*: wrong REST user or password, or the URL path does not match
  the username (`/nidorino/`).
- *Maintenance skipped: no restic repository*: run `restic init` from the client.
- *Prune failed (wrong password)*: `repository_password` differs from the one
  used at `restic init`.
