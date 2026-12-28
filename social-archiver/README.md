# Social Archiver — Home Assistant Addon

A multi-source media archiver. Archives public content from several social
sources into a single, browsable `/share` tree, for personal
inspiration/reference (outfits, landscapes, photography, locations). Runs one
pass per invocation — trigger it once a day from a HA automation — and sends a
Discord summary of what was downloaded. Instagram archives the latest posts of
each account by default, or its whole history with `instagram.full_history`
(the first pass then takes hours and reports its progress to Home Assistant).
Shopify shops are archived too: every product image, one folder per product.

> ⚠️ **Unofficial / personal use.** This addon fetches public content through
> third-party means. All media belongs to the original authors — use for
> personal, informational purposes only. Do not redistribute or pass content off
> as your own.

## Sources

| Source | Unit of work | Backed by | Status |
| --- | --- | --- | --- |
| `instagram` | a public username → its whole post history | [`@zweer/pixnoy-client`](https://github.com/Zweer/pixnoy-client) (Pixnoy mirror, Byparr for post pages) | ✅ working |
| `pinterest` | a search query → its pins + related searches | Pinterest's internal `/resource/BaseSearchResource/get/` JSON endpoint via a Byparr session | ✅ working |
| `shopify` | a shop URL → its whole catalog, every product image | [`@zweer/shopify-client`](https://github.com/Zweer/shopify-client) (public `/products.json`, Byparr once per shop, images from the CDN) | ✅ working |

Instagram and Pinterest are built on a **source-agnostic abstraction**
(`src/types.ts`): a provider takes one `target` (a username or a query) and
returns one `IngestCollection` of `IngestItem`s. Shopify has its own pipeline
(`src/shopify/`) because its unit is different (images that change over time),
but it shares the progress tracker, the Home Assistant sensors, the logger and
the Discord summary with the Instagram backlog.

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
- **Shopify:** for each configured shop, reads the whole catalog and archives the
  images of every product, once. See [Shopify](#shopify).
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
  shopify/<shop>/<YYYY-MM-DD>_<product-id>/<image-id>_<version>.<ext> + metadata.yaml
  .social-archiver/shopify/state.json               # images gone from the CDN, last pace
  .social-archiver/thumbs.lock                      # one run at a time (archive or thumbs)
  <item folder>/thumbs/<image name>.webp            # thumbnail of every image (not videos)
  <item folder>/thumbs/<image name>.fail            # the image could not be decoded
```

Instagram uses a per-post layout; Pinterest uses the same per-item layout
bucketed per query; Shopify has its own per-product layout (see
[Shopify](#shopify)). The first two share: atomic
`.partial`-then-rename commit, zero-padded 3-digit media filenames, a
`metadata.yaml` per item, and dedup by folder existence. Pinterest video pins
are treated exactly like Instagram mp4s.

The canonical item URL in `metadata.yaml` is **provided by the provider**
(Instagram: `https://www.pixnoy.com/it/post/<id>/`, the Pixnoy page, because
Pixnoy ids are not Instagram shortcodes; Pinterest:
`https://www.pinterest.com/pin/<pinid>/`). Instagram items carry
`source: "pixnoy"`; the old StoryNavigation items carry `source: "instagram"`.

## Thumbnails

Every image saved gets `thumbs/<name>.webp` (600 px wide, webp quality 75, EXIF
rotation applied, never enlarged) in its post or product folder, made with
[sharp](https://sharp.pixelplumbing.com) (one thread, no cache). The thumbnail
is written in the `.partial` folder, so it joins the atomic commit;
`metadata.yaml`, dedup, counts and the MQTT statistics are unchanged. A
thumbnail error is logged and counted but never fails the save; a `.fail` marker
stops the backfill from retrying it. `thumbnails.enabled: false` turns it off.

`mode: thumbs` is the backfill for an existing archive: no archiving, only the
missing thumbnails, then exit. It needs no state file (a thumbnail that exists
and is not older than its image is done), writes through `.partial` + rename,
and stops by itself at `thumbnails.stop_at` (for example `07:30`), so a Home
Assistant automation can start it at 05:30 every night until the log says
`0 to do`. HA cannot change `mode` from an automation, so for the same
effect with `mode: archive` set `thumbnails.backfill_after_archive` and
`stop_at`: the backfill runs after the archive pass, never changes its result.
The archiver sets umask 022: folders 755, files 644 (thumbnails included). See
[DOCS.md](DOCS.md#thumbnails).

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
| `shopify.shops` | `SA_SHOPIFY_SHOPS` / `_FILE` | shop addresses, e.g. `https://www.zuiki.it` (one entry per host) |
| `shopify.concurrency` | `SA_SHOPIFY_CONCURRENCY` | products downloaded in parallel from the CDN (default 4) |
| `shopify.page_delay_ms` | `SA_SHOPIFY_PAGE_DELAY_MS` | pause between catalog pages (default 3000) |
| `thumbnails.enabled` | `SA_THUMBNAILS_ENABLED` | webp thumbnail (600 px, q75) of every image saved, in `thumbs/` (default true) |
| `thumbnails.concurrency` | `SA_THUMBNAILS_CONCURRENCY` | backfill jobs, 1 or 2 (default 1) |
| `thumbnails.backfill_after_archive` | `SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE` | after the archiving pass, build the missing thumbnails until `stop_at` (default false) |
| `thumbnails.stop_at` | `SA_THUMBNAILS_STOP_AT` | `HH:MM` local time (HA time zone); the backfill stops by itself (default: run to the end in `mode: thumbs`; required for `backfill_after_archive`) |
| `mode` | `SA_MODE` | `archive` (default) or `thumbs`: only build the missing thumbnails, then exit |
| `request_delay_ms` | `SA_REQUEST_DELAY_MS` | gentle-on-source delay |
| `discord_webhook_url` | `SA_DISCORD_WEBHOOK_URL` | optional |
| `notify_empty` | `SA_NOTIFY_EMPTY` | notify even with nothing new |
| `output_dir` | `SA_OUTPUT_DIR` | archive root |
| `max_download_mb` | `SA_MAX_DOWNLOAD_MB` | per-file cap |
| `byparr_url` | `SA_BYPARR_URL` | FlareSolverr-compatible solver; **required for Instagram** (post pages); needed for a Shopify shop behind Cloudflare |
| `byparr_timeout_ms` | `SA_BYPARR_TIMEOUT_MS` | app-side solve cap (home-page solve; cold start covered by healthcheck) |
| `sources` | `SA_SOURCES` | comma-separated list of `instagram`, `pinterest`, `shopify`; unset/empty = all; unknown names are rejected at startup |

The entry point also accepts CLI flags (they win over `SA_SOURCES`): `--instagram` / `--pinterest` / `--shopify` run **only** the named source(s); `--no-instagram` / `--no-pinterest` / `--no-shopify` remove a source from the result. The run fails if no source is left. `--migrate-legacy` (delete) and `--dry-run` (list only) set the migration mode and win over `SA_INSTAGRAM_MIGRATE`.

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
`[pinterest/<query>]`, `[shopify]`, `[shopify/<shop>]`, `[ha]`, `[discord]`, `[migrate/<account>]`, `[config]`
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

## Shopify

Shopify shops are read through [`@zweer/shopify-client`](https://github.com/Zweer/shopify-client):
the public `/products.json` catalog and the Shopify CDN, no login and no Admin
API. Only the **product images** are archived (no collection covers, no
banners), and each product **once**, whatever collections it is in
(collections are not read at all).

**What a pass does.**

1. **Discovery.** For every shop, page through `/products.json` (250 products a
   page, `shopify.page_delay_ms` between pages: about 8 requests and 25 seconds
   for 1,700 products). It is cheap, so every pass reads the whole catalog; there
   is no cursor to keep. A shop that fails (challenge not cleared, Byparr down,
   site errors) is marked in the state with `lastError` and `since`, skipped for
   this pass and reported on Discord and in the sensors; the other shops go on.
2. **Plan.** Each product is compared with the disk. Not archived yet, or an
   image file missing (a new image, or a replaced one), means a download. A
   product whose data changed (title, price, stock, tags...) only gets its
   `metadata.yaml` rewritten, with no request.
3. **Download.** One queue of products, `shopify.concurrency` workers (default
   4). A worker saves a product whole: its missing images, one after the other,
   then `metadata.yaml`. Images come straight from the CDN, with no Byparr.

**Byparr, once per shop and pass.** A shop behind Cloudflare answers a plain
request with `403`. The client asks Byparr once to load the catalog, keeps the
Shopify session cookies it returns and replays them on plain requests for every
later page; it asks again only if the cookies are rejected. So Byparr sees one
request at a time, about one per shop and pass. A shop with no Cloudflare in
front needs no Byparr at all.

**Layout.**

```
shopify/<shop>/<YYYY-MM-DD>_<product id>/
  metadata.yaml
  <image id>_<version>.<ext>      one file per image version, e.g. 72263457669467_1778034954.jpg
```

`<shop>` is the host name without `www.` (`zuiki.it`), the date is the product's
creation date, and the product is found again by its id alone. `metadata.yaml`
holds the id, handle, URL, title, vendor, type, tags, `created_time`,
`updated_time`, `published_time`, the description as plain text, options,
variants (id, title, SKU, price, compare-at price, availability) and the list
of image files (`image_id`, `version`, `position`, size, alt text, variant ids),
plus `source: "shopify"`, `downloaded_at` (first download) and `refreshed_at`
(last rewrite).

**Deduplication and changed images.** An image is identified by its Shopify id
plus the `?v=` stamp of its CDN URL, and that is its file name. When an image is
replaced on the shop (a new id, or the same id with a new stamp) the new file is
**added** and the old one **stays**; `metadata.yaml` marks the old one
`on_site: false`. The URL from `/products.json` is already the original upload
(`width=` parameters can only shrink it), so there is nothing larger to ask for.
An image the CDN no longer has (404/410) is skipped, noted in the state and not
asked for again; `metadata.yaml` lists it as `unavailable`. A product's
`updated_at` also moves on stock and price changes, so it is only used for the
metadata, never to decide that images changed. The catalog can change during a
long pass, so a product may be listed twice or missed: duplicates are dropped by
id and the next pass catches what was missed.

**First pass and later passes.** The first pass downloads everything. On
zuiki.it that is about 1,700 products and 24,000 images (roughly 2.3 GB, around
20 minutes at 4 workers). It can be stopped and restarted at any time: what is on
disk is the record of what is done, and a product interrupted halfway is rebuilt
from its `.partial` folder. Later passes download only new products and new image
versions, so they take a minute or two.

**Safety switch.** When the CDN keeps refusing (429, 403 or 5xx), all workers
pause with a growing back-off. The run stops, keeps its state and ends with
status `error` and a reason after 20 refusals in a row with no success, or 30
minutes of cumulated pauses. A product that fails three times in a pass is left
for the next pass.

**Logs, progress, sensors, Discord.** Logs use `[shopify]` for the run and
`[shopify/<shop>]` for one shop, with the same phases and progress line as
Instagram (`progress 38.2% · 640/1676 · ETA 12m (20:41) · now zuiki.it`). The
ETA is the moving average of the time between two finished products, times the
products left; the first estimate uses the pace of the previous pass. Home
Assistant gets `sensor.social_archiver_shopify_*` (see
[DOCS.md](DOCS.md#home-assistant-sensors-mqtt)). Discord gets a message when
discovery ends (products and images to download, estimate) and the shop is part
of the end-of-run summary.

## Development

```bash
npm install
npm run typecheck
npm run build      # → dist/index.mjs (self-contained, minified)
npm run dev        # tsx src/index.ts (needs SA_* env / files)
npm test           # vitest
```

See [CHANGELOG.md](CHANGELOG.md) and [DOCS.md](DOCS.md).
