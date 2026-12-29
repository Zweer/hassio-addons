# Zweer's Home Assistant Addons

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Custom Home Assistant addons for my setup.

## Addons

### 🤖 [Kiro Crew](kirocrew/)

A persistent AI development workspace that runs [Kiro Crew](https://kiro.dev/crew/) on your HA hardware.

- Ingress integration (dashboard in HA sidebar)
- Long-running AI tasks, scheduled jobs, multi-session memory
- Optimized for RPi4 4GB
- Access via Discord/Telegram while away

### 📚 [Suwayomi](suwayomi/)

Self-hosted manga reader server ([Suwayomi/Tachidesk](https://github.com/Suwayomi/Suwayomi-Server)) running on your HA hardware.

- Runs Mihon (Tachiyomi) extensions, reads from any browser via ingress
- Readable from Mihon/Sorayomi clients locally or remotely (Cloudflare Tunnel)
- Optional authentication (basic/simple/ui login) for safe remote access
- Downloads into `/share/suwayomi`; library and settings persisted in `/data`
- Based on the official upstream Docker image (arm64 + amd64)

### 🎮 [RomM](romm/)

Self-hosted ROM library manager and in-browser player ([RomM](https://github.com/rommapp/romm)) running on your HA hardware — a "Plex for retro games".

- **Fits the \*arr flow:** search games in Prowlarr, send them to your existing download client, and drop them into `/share/romm/library/roms`. RomM scans that folder, organizes by platform, and enriches each title with metadata and artwork.
- **Play in the browser (EmulatorJS):** PS1, PSP, N64, NDS, GB/GBC/GBA, NES, SNES, Mega Drive/32X/CD, Master System, Game Gear, Saturn, Atari, and more — no client install. PS2/GameCube/Wii/Switch can be catalogued but not played in-browser.
- **Metadata providers:** IGDB (primary), MobyGames, ScreenScraper, SteamGridDB, RetroAchievements and keyless Hasheous — all optional.
- **Uses the existing MariaDB addon** (`core-mariadb`) — no second database engine wasting RAM on the Pi.
- **Highly configurable:** per-player emulation toggles, scheduled/filesystem-triggered re-scans, kiosk mode, HTTPS-secure cookies; scan/web workers tuned to leave headroom for HA on an RPi4 4GB.
- **Access:** LAN on a port you pick (no ingress — RomM's nginx serves from root), or remotely via Cloudflare Tunnel with secure cookies. Based on the official image (arm64 + amd64).

See [`romm/DOCS.md`](romm/DOCS.md) for the full setup guide (MariaDB database, IGDB credentials, folder layout, Cloudflare).

### 🔄 [Git Sync](git-sync/)

One-shot, SSH-first, bidirectional Git sync for your Home Assistant config, running on your HA hardware.

- On start it pulls (`--ff-only`) then pushes (no force) and self-exits — no always-on process
- Fail-safe: on any conflict it stops, touches nothing, logs, and exits non-zero (never merges, never force-pushes)
- Git checkout lives in `/data/gitrepo`, separate from `/config`
- SSH deploy key only; excludes secrets, `.storage/`, the database, HACS `custom_components/`, backups, etc.
- Writes `/config/.gitsync_status.json` each run for HA sensors; start it from an automation via the Supervisor API

See [`git-sync/DOCS.md`](git-sync/DOCS.md) for deploy-key setup, the fail-safe model, and HA automation examples.

### 💾 [Restic Server](restic-server/)

Append-only [restic](https://restic.net) REST server ([rest-server](https://github.com/restic/rest-server)) that receives encrypted backups from a remote host (e.g. a VPS), typically over Tailscale.

- `--append-only --private-repos`: one repository per user, the client can never delete or rewrite its backups
- Standard port mapping (8000, changeable in the Network section): reachable from the tailnet and the home LAN, protected by REST passwords, append-only mode and client-side encryption
- Multi-user: each entry of `users` gets its own private repository and REST password; htpasswd generated at start, no default secrets, refuses to start without valid users
- Bundled `restic` runs a daily local `forget --prune` (7 daily / 4 weekly / 6 monthly) and a weekly `check` for every user, directly on `/share/restic`
- With an MQTT broker (e.g. Mosquitto) it publishes per-user backup entities to Home Assistant via MQTT discovery: backup status, last snapshot, snapshot count, repository size, last prune/check and a "backup stale" problem sensor. Credentials come from the Supervisor, nothing to configure
- aarch64 + amd64

See [`restic-server/DOCS.md`](restic-server/DOCS.md) for the network model and client setup.

### 🖼️ [Social Archiver Web](social-archiver-web/)

Read-only [nginx](https://nginx.org) that serves the images archived by Social Archiver (`/share/social-archiver`) to a web portal.

- Share mapped read-only; `GET`/`HEAD` only, image extensions only, no listing, no dot-files, path traversal blocked
- `/files/<path relative to /share/social-archiver>` plus `/health` for the HA watchdog (503 when the share is missing)
- `ETag`, `Range`, long-lived `Cache-Control`; thumbnails by convention in `thumbs/<name>.webp`
- Standard port mapping (container 8080, host 8085 by default, changeable in the Network section). **No authentication**: keep it behind cloudflared with Cloudflare Access, never expose it directly on the Internet
- aarch64 + amd64

See [`social-archiver-web/DOCS.md`](social-archiver-web/DOCS.md) for the URLs and the network model.

### ✍️ [Darkroom Ingest](darkroom-ingest/)

Write-only ingest service for [Darkroom](https://github.com/Zweer/darkroom): receives original images with `PUT /files/darkroom/<path>` and stores them in `/share/social-archiver/darkroom`, where Social Archiver Web serves them.

- Bearer token (option `token`, required), compared in constant time; reached over the tailnet only, never behind Cloudflare Access
- Verifies `X-Content-SHA256`, writes `.partial` then `link()`: never overwrites (`412`), never deletes (no `DELETE`), only `darkroom/`, only `jpg`/`jpeg`/`png`/`webp`/`gif`
- Configurable size limit per file, cap for `darkroom/` and minimum free space (`507`); at most 2 uploads at once; stale `.partial` files removed
- Standard port mapping (container 8080, host 8086 by default). No runtime dependencies (one bundled Node file)
- aarch64 + amd64

See [`darkroom-ingest/DOCS.md`](darkroom-ingest/DOCS.md) for the contract, the options and the network model.

## Installation

Add this repository to your Home Assistant addon store:

[![Add repository](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2FZweer%2Fhassio-addons)

Or manually: **Settings → Add-ons → Add-on Store → ⋮ → Repositories** → paste:
```
https://github.com/Zweer/hassio-addons
```

## Hardware

| Hardware | RAM | Kiro Crew |
|----------|-----|-----------|
| RPi4 4GB | 4GB | ✅ (pool_size=1) |
| RPi4 8GB | 8GB | ✅ (pool_size=2) |
| NUC / Mini-PC | 8-16GB | ✅ Full features |

## Development

### Shared logging

The addon scripts log in one format, the same as the Node addons:

```
2026-12-23 14:02:11 CET INFO  [git-sync] PULL: fetching origin/main
```

Local time, a coloured fixed-width level (`NO_COLOR` turns colours off), the
tag, the message; errors on stderr; `LOG_LEVEL` (`debug`, `info`, `warning`,
`error`) sets the threshold. The canonical implementation is
[`shared/log.sh`](shared/log.sh) (functions `log_info`, `log_debug`, `log_warn`,
`log_error`, `log_step`, `log_ok`, `log_die`; bash and POSIX sh).

Each addon is built from its own folder, so an addon that uses it keeps an
identical copy as `<addon>/log.sh`. Edit only `shared/log.sh`, then run
`scripts/sync-shared.sh` to refresh the copies (`--add <addon>` to start using
it in a new addon). The Lint job runs `scripts/sync-shared.sh --check` and fails
when a copy drifts, and tests `shared/log.sh` under bash and POSIX sh
(`shared/test_log.sh`). A change to the shared file touches every addon that
uses it, so each one gets its own release.

## License

MIT — see [LICENSE](LICENSE).
