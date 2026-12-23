# `local/` — maintainer's self-hosted setup

> **This folder is NOT the Home Assistant addon.** It is not released, not
> published, and not installable through Home Assistant. It is a development
> convenience for running the archiver on a regular PC on demand. This is the
> primary real-world way `social-archiver` is used.

## Why

Instagram and Pinterest sit behind a Cloudflare managed challenge (Pixnoy post pages for
Instagram; Pinterest for its internal search endpoint), and so do some Shopify shops (zuiki.it), so the archiver needs a
reachable [Byparr](https://github.com/ThePhaseless/Byparr) solver. Byparr runs a
real stealth browser and wants about 1-1.5 GB of RAM per parallel session — an
RPi4/4 GB running Home Assistant generally can't also host it.

This setup runs the archiver on a more capable machine, on demand, and uses
**the shared Byparr on the VPS** by default (`SA_BYPARR_URL` in `.env`,
`http://100.117.95.54:8191`): it already has 8 GB, enough for the default 4
parallel sessions, and one Byparr per machine is cheaper than two. A local
Byparr is optional: `make run BYPARR=local` starts one next to the archiver.

## How it works

`make run` (see [Usage](#usage)):

1. **rebuilds** the archiver image from the current `src/` (via `--build`, so a
   code change always takes effect — see the note below);
2. with `BYPARR=local` only: starts a local **Byparr** and waits until its
   healthcheck reports healthy (otherwise the archiver uses `SA_BYPARR_URL`);
3. runs the archiver (built from the parent addon's `../Dockerfile`, same source
   tree — no divergent image) for **one archive pass**, then exits;
4. tears the **whole stack** down once the archiver exits.

> **Always rebuild.** `make run` passes `--build` on purpose. A plain
> `docker compose up` reuses whatever image is cached under the `local-archiver`
> tag, so after you edit the source it would silently run STALE code until a
> manual `make build`. Forcing a rebuild every run keeps `make run` honest. The
> build is cached layer-by-layer, so an unchanged tree rebuilds in seconds.

The local Byparr (`BYPARR=local`) has `restart: unless-stopped` so it stays up
as a long-running solver. That means a plain `docker compose --profile byparr up`
would leave it running (and the command hanging) after the archiver's single
pass finishes. The one-shot run
uses `--abort-on-container-exit --exit-code-from archiver`, which stops every
service as soon as the archiver exits and makes the command's exit code match
the archiver's. The `Makefile` wraps this so you don't have to remember the
flags.

## Cold-start note (local Byparr)

A local Byparr's **first** solve is slow: the stealth browser starts cold, and under
host memory/CPU load that initial Cloudflare solve has been seen to take
**2-3 minutes**. To keep a cold `docker compose up` reliable:

- The compose healthcheck does a **real** FlareSolverr solve and only reports
  `healthy` once Byparr proves it can clear a challenge — so the archiver's
  `depends_on: service_healthy` no longer fires while the browser is still
  warming up. The timing is generous (`start_period: 180s`, `timeout: 150s`).
  **This healthcheck (with its own timeout) is what absorbs the slow cold
  start** — not the archiver's own solve timeout.
- `SA_BYPARR_TIMEOUT_MS` (in `.env`, default `45000`) caps the archiver's own
  Byparr solve. For Pinterest the archiver solves the **home page** — which
  settles quickly — instead of the infinite-scroll search page that never
  reaches `networkidle` and used to burn the full timeout on every query. Since
  the cold start is already covered by the healthcheck above, this app-side
  timeout can stay low (45s) without risking the initial unblock.

The archiver gets its config from environment variables injected by the compose
file (`SA_OUTPUT_DIR`, `SA_INSTAGRAM_ACCOUNTS_FILE`, `SA_PINTEREST_QUERIES_FILE`,
`TZ`, and `SA_BYPARR_URL` from `.env` or the VPS default) plus your local `.env`. It bypasses the addon's
`run.sh` (which expects Hassio's `/data/options.json` or an in-image
`/app/.env`) by running `node dist/index.mjs` directly.

## Output → Samba mount

The archiver writes to `/archive` inside the container, bind-mounted from
`SA_HOST_OUTPUT` on the host (default `./archive`). The code is Samba-agnostic:
mount the Pi's `/share` on your PC with your OS (CIFS/SMB) and point
`SA_HOST_OUTPUT` at that mount, e.g. `/mnt/pi-share/social-archiver`. The
archive then lands on the Pi exactly as the addon would write it.

Layout on disk:

```
<output>/
  instagram/<username>/<YYYY-MM-DD>_<pixnoy-post-id>/001.jpg|mp4 + metadata.yaml
  .social-archiver/instagram/    # resumable backlog state (cursors, queues)
  pinterest/<query-slug>/query.yaml
  pinterest/<query-slug>/related_searches.yaml
  pinterest/<query-slug>/<pinid>/001.jpg|mp4 + metadata.yaml
```

## Usage

```bash
cd local

cp .env.example .env                 # tweak delays, Discord webhook, SA_HOST_OUTPUT
cp accounts.txt.example accounts.txt # one public IG username per line (or empty)
cp queries.txt.example queries.txt   # one Pinterest query per line (or empty)
cp shops.txt.example shops.txt       # one Shopify shop URL per line (or empty)

make run                             # one pass with SA_BYPARR_URL (the VPS by default)
make run BYPARR=local                # local Byparr → one pass → whole stack exits
```

**Time zone.** The container uses the host's time zone: the Makefile reads it
(`timedatectl`, else the `/etc/localtime` symlink) and passes it as `TZ`, and
`/etc/localtime` is mounted read-only. `/etc/timezone` is not used, because it
can disagree with the zone the system really runs (it does on the VPS). Running
`docker compose` without the Makefile falls back to UTC unless `TZ` is set.

`accounts.txt`, `queries.txt` and `shops.txt` are bind-mounted into the container, so
**all three files must exist** even if you only use one source — leave the unused ones
with just comments (empty effective list → that source is skipped).

Without the `Makefile`, the equivalent raw command is:

```bash
TZ=$(timedatectl show -p Timezone --value) docker compose up --abort-on-container-exit --exit-code-from archiver
# with the local Byparr:
COMPOSE_PROFILES=byparr SA_BYPARR_URL=http://byparr:8191 docker compose up --abort-on-container-exit --exit-code-from archiver
```

To archive some sources only, pass variables (`make` would swallow `--flags`):
`make run ONLY_SHOPIFY=1` (or `ONLY_INSTAGRAM=1`, `ONLY_PINTEREST=1`) runs just
that source; `make run NO_PINTEREST=1` (or `NO_INSTAGRAM=1`, `NO_SHOPIFY=1`)
runs all the others. The `ONLY_` variables can be combined, and so can the `NO_`
ones. They set `SA_SOURCES`, which you can also put in `.env` as a
comma-separated list (`instagram`, `pinterest`, `shopify`; empty = all; unknown
names are rejected at startup). Other handy `make` targets: `make down` (stop and remove the stack, local Byparr included), `make logs`
(follow logs), `make build` (rebuild the archiver image without running).

`accounts.txt`, `queries.txt`, `shops.txt`, `.env`, and `archive/` are gitignored.

## Sources

- **Instagram** — one public username per line in `accounts.txt`. Wins over any
  `SA_INSTAGRAM_ACCOUNTS`. By default only the latest posts (first page) are
  archived; set `SA_INSTAGRAM_FULL_HISTORY=true` in `.env` for the whole
  history (hours the first time; stop it with Ctrl+C and `make run` again to
  resume). `SA_INSTAGRAM_CONCURRENCY` (default 4) is the number of parallel
  Byparr sessions, about 1-1.5 GB each on Byparr. The
  progress is logged every `SA_PROGRESS_INTERVAL_SECONDS`; to also get Home
  Assistant sensors set `SA_MQTT_URL` in `.env` (see the addon
  [DOCS](../DOCS.md#home-assistant-sensors-mqtt)).
  `make run MIGRATE=dry-run` lists the old StoryNavigation folders that would
  be deleted once an account is complete; `make run MIGRATE=delete` deletes
  them.
- **Shopify** — one shop URL per line in `shops.txt` (e.g. `https://www.zuiki.it`).
  Every product image of the shop is archived under `shopify/<shop>/`, each
  product once; a replaced image keeps both versions. The first pass downloads
  the whole catalog (zuiki.it: about 24,000 images, 2.3 GB, around 20 minutes),
  later ones only what is new. A shop behind Cloudflare needs `SA_BYPARR_URL`
  (asked once per shop and pass). `SA_SHOPIFY_CONCURRENCY` (default 4) and
  `SA_SHOPIFY_PAGE_DELAY_MS` (default 3000) tune it. Stop it with Ctrl+C and
  `make run` again to resume.
- **Pinterest** — one search query per line in `queries.txt`. Traversal is
  controlled by `SA_PINTEREST_DEPTH` (1 = seeds only), `SA_PINTEREST_MAX_IMAGES`
  (pins per query) and the required `SA_PINTEREST_MAX_QUERIES` (total cap).
  Related ("guided") searches are written to `related_searches.yaml` for every
  visited query, and followed only when `SA_PINTEREST_DEPTH` > 1.
