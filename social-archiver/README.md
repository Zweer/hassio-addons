# Social Archiver — Home Assistant Addon

A multi-source media archiver. Archives public content from several social
sources into a single, browsable `/share` tree, for personal
inspiration/reference (outfits, landscapes, photography, locations). Runs one
pass per invocation — trigger it once a day from a HA automation — and sends a
Discord summary of what was downloaded. Instagram archives the latest posts of
each account by default, or its whole history with `instagram.full_history`
(the first pass then takes hours and reports its progress to Home Assistant).

> ⚠️ **Unofficial / personal use.** This addon fetches public content through
> third-party means. All media belongs to the original authors — use for
> personal, informational purposes only. Do not redistribute or pass content off
> as your own.

## Sources

| Source | Unit of work | Backed by | Status |
| --- | --- | --- | --- |
| `instagram` | a public username → its whole post history | [`@zweer/pixnoy-client`](https://github.com/Zweer/pixnoy-client) (Pixnoy mirror, Byparr for post pages) | ✅ working |
| `pinterest` | a search query → its pins + related searches | Pinterest's internal `/resource/BaseSearchResource/get/` JSON endpoint via a Byparr session | ✅ working |

The whole thing is built on a **source-agnostic abstraction** (`src/types.ts`):
a provider takes one `target` (a username or a query) and returns one
`IngestCollection` of `IngestItem`s. The orchestration, storage and
notification code never depend on the source.

## Primary usage: `local/`

The main real-world way this runs is the `local/` Docker Compose flow on a PC
(Byparr + archiver, one pass, then exit) — **not** the Home Assistant runtime.
Byparr's stealth browser needs ~1 GB of RAM, more than a small RPi running HA
can spare. See [`local/README.md`](local/README.md).

The Home Assistant addon manifest (`config.yaml`) exists and follows the repo's
standard addon structure, but is not the center of gravity.

## What it does

- **Instagram:** archives the latest posts (default) or, with
  `instagram.full_history`, the **whole history** of each configured public
  profile (8000+ posts is fine): images, videos and carousels in full
  resolution, with captions and metadata. On every later pass it only reads the
  newest feed pages and downloads what is new. See
  [Instagram backlog](#instagram-backlog).
- **Pinterest:** takes a list of seed search queries and, up to a configurable
  `depth`, follows Pinterest's *related searches* breadth-first, archiving each
  query's pins (images and video pins) via Pinterest's internal search endpoint,
  with a Byparr session clearing Cloudflare.
- Organizes everything under the output dir (see [Layout](#storage-layout)).
- Skips already-downloaded items (state = the filesystem, no database).
- Sends a **Discord webhook** summary grouped by source.

## Storage layout

```
<output>/
  instagram/<username>/<YYYY-MM-DD>_<pixnoy-post-id>/001.jpg|mp4 + metadata.yaml
  .social-archiver/instagram/state.json              # resumable backlog state
  .social-archiver/instagram/<username>.queue.ndjson # discovered post ids
  pinterest/<query-slug>/query.yaml                 # text, depth, provenance, timestamp
  pinterest/<query-slug>/related_searches.yaml       # always written, any depth
  pinterest/<query-slug>/<pinid>/001.jpg|mp4 + metadata.yaml
```

Instagram uses a per-post layout; Pinterest uses the same per-item layout
bucketed per query. Both share: atomic
`.partial`-then-rename commit, zero-padded 3-digit media filenames, a
`metadata.yaml` per item, and dedup by folder existence. Pinterest video pins
are treated exactly like Instagram mp4s.

The canonical item URL in `metadata.yaml` is **provided by the provider**
(Instagram: `https://www.pixnoy.com/it/post/<id>/`, the Pixnoy page, because
Pixnoy ids are not Instagram shortcodes; Pinterest:
`https://www.pinterest.com/pin/<pinid>/`). Instagram items carry
`source: "pixnoy"`; the old StoryNavigation items carry `source: "instagram"`.

## Pinterest traversal semantics

- **`depth`** (1-based): `1` = only the seed queries; `2` = seeds + one level of
  related; `3` = seeds + related + related-of-related. **`depth=0` is a config
  error** (it does *not* mean unlimited) — the run fails fast at startup.
- **`max_queries`** (required): hard safety cap on the total number of queries
  visited in a run. When hit, the orchestrator stops cleanly and logs it.
- **`max_images`**: max pins archived per query.
- **Traversal order:** BFS, seed-first (seeds in config order, then related
  breadth-first).
- **Dedup:** across queries *and* across runs. At startup the archive is
  scanned once (`pinterest/<query-slug>/<pinid>/`) to build an index of every
  already-archived pin id. A pin found under any query is never downloaded
  again; it still counts toward `max_images` of the query that saw it again,
  and that query is recorded in `also_seen_in.yaml` inside the original pin
  folder. A per-run in-memory set additionally lets the first query of a run
  keep a pin. Only exact pin ids are matched: the same image re-pinned under a
  different pin id is a different pin and is still downloaded (no perceptual
  hashing).
- Instagram dedup is by post id (the id in the `<date>_<id>` folder name)
  *before* any media download, so already-archived posts are never fetched again.
- `related_searches.yaml` is written for **every** visited query regardless of
  depth.

## Configuration

On Home Assistant, `config.yaml` exposes the options below; `run.sh` reads
`options.json` into `SA_*` env vars. Locally, the same settings come through
`SA_*` env vars via `run.sh` / `docker-compose`, with file-based lists for the
long ones (`SA_INSTAGRAM_ACCOUNTS_FILE`, `SA_PINTEREST_QUERIES_FILE`).

| Option | Env var | Notes |
| --- | --- | --- |
| `instagram.accounts` | `SA_INSTAGRAM_ACCOUNTS` / `_FILE` | public usernames |
| `instagram.full_history` | `SA_INSTAGRAM_FULL_HISTORY` | `false` (default): only the latest posts, the first Pixnoy page (12); `true`: the whole history |
| `instagram.concurrency` | `SA_INSTAGRAM_CONCURRENCY` | parallel Byparr sessions for post pages (default 4; each uses about 1-1.5 GB on Byparr) |
| `instagram.post_delay_ms` | `SA_INSTAGRAM_POST_DELAY_MS` | pause after each post, per worker (default 2000) |
| `instagram.block_media` | `SA_INSTAGRAM_BLOCK_MEDIA` | Byparr renders post pages without images, media and fonts, about 15% faster (default true; needs Byparr 3.x) |
| `instagram.page_delay_ms` | `SA_INSTAGRAM_PAGE_DELAY_MS` | pause between feed pages; `0`/unset = 2.5-4 s |
| `instagram.migrate_legacy` | `SA_INSTAGRAM_MIGRATE` | `off` (default), `dry-run` or `delete`: legacy StoryNavigation folders |
| `progress_interval_seconds` | `SA_PROGRESS_INTERVAL_SECONDS` | progress log + Home Assistant update period (default 60) |
| `log_level` | `SA_LOG_LEVEL` | `debug`, `info` (default), `warning` or `error` |
| — | `SA_MQTT_URL`, `SA_MQTT_USERNAME`, `SA_MQTT_PASSWORD` | local runs only: MQTT broker for the Home Assistant sensors (on Home Assistant the Supervisor provides it) |
| `pinterest.queries` | `SA_PINTEREST_QUERIES` / `_FILE` | seed search queries |
| `pinterest.depth` | `SA_PINTEREST_DEPTH` | 1-based; 0 is an error |
| `pinterest.max_images` | `SA_PINTEREST_MAX_IMAGES` | pins per query |
| `pinterest.max_queries` | `SA_PINTEREST_MAX_QUERIES` | **required**; total cap |
| `request_delay_ms` | `SA_REQUEST_DELAY_MS` | gentle-on-source delay |
| `discord_webhook_url` | `SA_DISCORD_WEBHOOK_URL` | optional |
| `notify_empty` | `SA_NOTIFY_EMPTY` | notify even with nothing new |
| `output_dir` | `SA_OUTPUT_DIR` | archive root |
| `max_download_mb` | `SA_MAX_DOWNLOAD_MB` | per-file cap |
| `byparr_url` | `SA_BYPARR_URL` | FlareSolverr-compatible solver; **required for Instagram** (post pages) |
| `byparr_timeout_ms` | `SA_BYPARR_TIMEOUT_MS` | app-side solve cap (home-page solve; cold start covered by healthcheck) |
| `sources` | `SA_SOURCES` | comma-separated: `instagram,pinterest`, `instagram` or `pinterest`; unset/empty = all; unknown names are rejected at startup |

The entry point also accepts CLI flags (they win over `SA_SOURCES`): `--instagram` / `--pinterest` run **only** the named source(s); `--no-instagram` / `--no-pinterest` remove a source from the result. The run fails if no source is left. `--migrate-legacy` (delete) and `--dry-run` (list only) set the migration mode and win over `SA_INSTAGRAM_MIGRATE`.

## Instagram backlog

Instagram goes through [Pixnoy](https://www.pixnoy.com) with
[`@zweer/pixnoy-client`](https://github.com/Zweer/pixnoy-client).

**Latest posts or whole history.** `instagram.full_history` chooses:

- `false` (default): only the latest posts, the first Pixnoy page (12 posts),
  like the old StoryNavigation source. No full discovery, no backlog and no
  migration (`migrate_legacy` is ignored, with a warning); progress, ETA and
  sensors count only those posts. Run daily, the archive grows forward.
- `true`: the whole history, as described below: a resumable full discovery,
  the backlog, then only the newest pages on later passes.

Switching either way loses nothing. The full-discovery state (cursor, status,
totals) is kept while `full_history` is off, so turning it back on resumes the
backlog exactly where it stopped; an account whose backlog is complete stays
complete.

With `full_history`, a pass has two phases.

1. **Discovery.** Every account's feed is walked page by page (12 posts per
   page, 2.5-4 s between pages: about 30 minutes for 8000 posts). The cursor
   and the discovered post ids are saved after every page in
   `<output>/.social-archiver/instagram/`, so a crash or restart resumes at the
   same page. An account whose full discovery already finished only re-reads
   the top of its feed and stops after two pages with nothing new: that is the
   daily monitoring.
2. **Download.** One queue across all accounts holds the posts not on disk yet.
   `instagram.concurrency` workers (default 4) take a post each: load its page
   through Byparr (5-17 s; the site refuses plain requests for post pages),
   then download every media file at once, because the signed media URLs expire
   in about four days. What is on disk is the record of what is done, so a
   restart rebuilds the queue from the folders. On a rate limit (`429`) every
   worker backs off and the client asks Byparr for a fresh session. A post that
   fails three times is left for the next pass; one that is gone from the site
   counts as done.

**Failing accounts.** An account Pixnoy cannot serve (unknown or private
profile: `Profile unavailable (code 403, 21408)`, or a feed error) is tried
once per pass, marked in the state with `lastError` and `since` (first
failure), skipped for the rest of the pass and reported in the summary, on
Discord and in the Home Assistant sensors. It never blocks the other accounts.

**Safety switch.** The download stops for the pass, keeps its state and ends
with status `error` and a reason when Pixnoy keeps refusing: 20 rate limits in
a row without any success, or 30 minutes of cumulated pauses. It also stops at
once when Byparr cannot be reached. The next pass continues from there.

A full 8000-post account is roughly 13 hours at the default 4 workers:
Byparr time is the cost.

**Speed.** Each post costs one Byparr page load (12-17 s). `block_media`
(default on) has Byparr skip images, media and fonts while rendering, about 15%
faster; the media are still downloaded in full resolution from the links on the
page. Byparr is CPU- and memory-bound: each parallel session (one per worker)
uses about 1.5 cores and **1-1.5 GB of RAM on Byparr**, and the throughput stops
growing at about 4 sessions on 6 cores (measured: 2 → 7 posts/min,
4 → 10 posts/min, 6 → 5 posts/min). The default `concurrency: 4` needs a Byparr
with at least 6 free cores and 8 GB (check the memory limit of the Byparr
container too: at 4 GB it chokes above 2-3 sessions); use 2-3 on smaller
machines, and a lower `post_delay_ms` (e.g. 500) to go a little faster. The safety switch stops the run if Pixnoy starts refusing.
The run can be stopped at any time (SIGTERM): it finishes the posts in flight
and keeps its state.

### Logs and progress

Every line is `YYYY-MM-DD HH:MM:SS TZ LEVEL [tag] message`, in local time, with
the level coloured (`NO_COLOR` turns colours off). The tag is the source or the
service: `[instagram]`, `[instagram/<account>]`, `[pinterest]`,
`[pinterest/<query>]`, `[ha]`, `[discord]`, `[migrate/<account>]`, `[config]`
and `[run]` for the run itself. `log_level` sets the threshold; `debug` adds
every feed page and every saved post. A real run, one account unavailable:

```
2026-12-23 16:01:46 CET INFO  [instagram] start: 2 account(s) through Pixnoy, 2 worker(s), Byparr http://100.117.95.54:8191
2026-12-23 16:01:46 CET INFO  [instagram] ── discovery: 2 account(s) ──
2026-12-23 16:01:46 CET INFO  [instagram/eule_emma_] discovery: start, full feed from the first page
2026-12-23 16:01:46 CET ERROR [instagram/eule_emma_] discovery failed, skipped this run: Profile unavailable: eule_emma_ (code 403, 21408) (failing since 2026-12-23 16:01:46 CET)
2026-12-23 16:01:46 CET INFO  [instagram/nasaroman] discovery: start, full feed from the first page
2026-12-23 16:01:47 CET INFO  [instagram/nasaroman] discovery: done (end of the feed), 14 posts known, 14 new in 2 page(s)
2026-12-23 16:01:47 CET INFO  [instagram] discovery finished: 14 post(s) to download, first estimate ~2m (16:03), 1 account(s) skipped
2026-12-23 16:01:47 CET INFO  [instagram] ── download: 14 post(s) to fetch from 1 account(s), 0 already archived, 2 worker(s) ──
2026-12-23 16:02:46 CET INFO  [instagram/nasaroman] 4/14 (28.6%)
2026-12-23 16:02:46 CET INFO  [instagram] progress 28.6% · 4/14 · ETA 2m (16:04) · now @nasaroman
2026-12-23 16:04:25 CET INFO  [instagram] ── download: done, 14 saved, 0 left for a later run ──
2026-12-23 16:04:25 CET WARN  [instagram] ── summary: run done, 14 post(s) saved (36 file(s)), 1 account(s) skipped: eule_emma_ ──
2026-12-23 16:04:25 CET INFO  [instagram] monitoring: next runs read only the newest pages of nasaroman
```

Discovery says when each account starts and ends, how many posts it knows and
why it ended (`end of the feed` for a full discovery, `no new posts in 2 pages`
for the monitoring of an account that is already complete). A long discovery
logs a line every 25 pages, and the progress log shows the posts found so far.

The progress line comes every `progress_interval_seconds` during the download:
percentage, posts done/total, ETA in local time (with the date when it is not
today) and the account being downloaded. The **total** is the posts to download
in this pass (everything discovered minus what is already archived), over all
accounts. The **ETA** is the moving average (last 30 posts) of the wall-clock
time between two completed posts, times the posts left; it is `?` until two
posts are done. The first estimate, at the end of discovery, uses the pace of
the previous pass (or a guess on the very first one).

At the end: the download banner, a summary (saved, not saved, skipped
accounts), and which accounts are now only monitored and which still have a
backlog.

### Discord

With `discord_webhook_url` set, Instagram sends two messages: one when
discovery ends (posts to download, estimated time, skipped accounts; silent on
a quiet daily run unless `notify_empty`) and one at the end of the run (new
posts per account with a few previews, errors, skipped accounts, early stop and
posts left). Pinterest results go in the same end-of-run message.

### Run status

`sensor.social_archiver_instagram_status` (see [DOCS.md](DOCS.md#home-assistant-sensors-mqtt)):

| Status | Meaning |
| --- | --- |
| `idle` | the run started and has not begun discovering yet |
| `discovering` | **active**: reading the feeds |
| `downloading` | **active**: downloading posts |
| `migrating` | **active**: deleting legacy folders (only with `migrate_legacy`) |
| `done` | finished cleanly |
| `error` | finished, but an account was skipped or the download stopped early (`reason` attribute) |
| `stopped` | stopped by SIGTERM; the next start resumes |

Only `discovering`, `downloading` and `migrating` mean a run is going on. An
automation that must not start a second run can test
`status not in [discovering, downloading, migrating]`. When the addon dies
without closing, every entity is `unavailable` (MQTT last will).

### Home Assistant sensors

When an MQTT broker is available the addon publishes the progress through MQTT
discovery, the same way as the restic-server addon. The entities are listed in
[DOCS.md](DOCS.md#home-assistant-sensors-mqtt). On Home Assistant the
credentials come from the Supervisor (`services: mqtt:want`), so there is
nothing to configure; locally set `SA_MQTT_URL` (and optionally
`SA_MQTT_USERNAME` / `SA_MQTT_PASSWORD`).

Why MQTT: the addon is a one-shot job that exits, so the entities must outlive
the process. MQTT discovery creates real entities (unique ids, one device)
whose last values are retained. The Supervisor/Core REST API would create
entities that vanish on restart and would need extra API permissions.

### Migrating from StoryNavigation

The old source wrote `instagram/<user>/<date>_<numeric id>/` folders with
`source: "instagram"`. There is no id mapping: once an account's backlog is
complete its old folders are deleted, and a post StoryNavigation had that
Pixnoy lacks is lost, on purpose. Only folders whose `metadata.yaml` says
`source: "instagram"` are deleted. Pixnoy folders, folders without readable
metadata and `.partial` leftovers are never touched. It is done per account,
never before that account's backlog is complete.

```bash
node dist/index.mjs --dry-run            # lists what would be deleted
node dist/index.mjs --migrate-legacy     # deletes it
```

On Home Assistant set `instagram.migrate_legacy` to `dry-run`, read the log,
then set it to `delete`. An account that is not complete yet is reported as
"blocked" (the dry run still lists what is waiting).

## Development

```bash
npm install
npm run typecheck
npm run build      # → dist/index.mjs (self-contained, minified)
npm run dev        # tsx src/index.ts (needs SA_* env / files)
npm test           # vitest
```

See [CHANGELOG.md](CHANGELOG.md) and [DOCS.md](DOCS.md).
