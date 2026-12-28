# Social Archiver — Documentation

This addon archives public content from multiple social sources into `/share`.
It runs **one pass per invocation** and exits — schedule it from a Home
Assistant automation (e.g. once a day). By default Instagram archives the
latest posts of every account; with `instagram.full_history` the very first
pass archives the whole history and can take many hours, later passes only
fetch what is new.

> The primary real-world usage is the `local/` Docker Compose flow on a PC, not
> the Home Assistant runtime. See [`local/README.md`](local/README.md).

## Installation (Home Assistant)

1. Add this repository to the Supervisor add-on store.
2. Install **Social Archiver**.
3. Configure the options (below) and point `byparr_url` at a reachable
   [Byparr](https://github.com/ThePhaseless/Byparr) instance.
4. Start the add-on from an automation on your schedule.

## Options

```yaml
instagram:
  accounts:
    - nasa
    - natgeo
  full_history: false   # true: whole history; false: latest posts (first page)
  concurrency: 4        # parallel Byparr sessions (each ~1-1.5 GB on Byparr)
  post_delay_ms: 2000   # pause after each post, per worker
  block_media: true     # Byparr skips images/media/fonts, ~15% faster
  page_delay_ms: 0      # feed pages; 0 = 2.5-4 s
  migrate_legacy: "off" # off | dry-run | delete (old StoryNavigation folders)
pinterest:
  queries:
    - "boardroom outfit women 2026"
    - "minimalist living room"
  depth: 2            # 1 = seeds only; 2 = seeds + related; 0 = ERROR
  max_images: 50      # pins archived per query
  max_queries: 20     # REQUIRED total cap on queries visited this run
shopify:
  shops:
    - https://www.zuiki.it
  concurrency: 4        # products downloaded in parallel from the CDN
  page_delay_ms: 3000   # pause between catalog pages
thumbnails:
  enabled: true         # a webp thumbnail next to every image saved
  concurrency: 1        # backfill jobs, 1 or 2
  backfill_after_archive: false  # true: after the archive pass, build the missing thumbnails until stop_at
  stop_at: "07:30"      # local time (Home Assistant time zone): the backfill stops by itself
mode: archive           # archive | thumbs (build the missing thumbnails, then exit)
request_delay_ms: 1500
notify_empty: false
discord_webhook_url: "https://discord.com/api/webhooks/…"
output_dir: "/share/social-archiver"
max_download_mb: 50
byparr_url: "http://byparr:8191"
byparr_timeout_ms: 45000
progress_interval_seconds: 60
log_level: info      # debug | info | warning | error
sources: []   # empty = all; or e.g. [instagram]
```

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `instagram.accounts` | list of str | `[]` | Public Instagram usernames. The whole history of each is archived. |
| `instagram.full_history` | bool | `false` | `false`: only the latest posts (the first Pixnoy page, 12 posts), like the old StoryNavigation source; no backlog, `migrate_legacy` ignored. `true`: the whole history (resumable full discovery, then only the newest pages). Switching keeps the saved state. |
| `instagram.concurrency` | int 1-10 | `4` | Parallel Byparr sessions for post pages. Each takes 12-17 s, about 1.5 CPU cores and **1-1.5 GB of RAM on Byparr**; 4 is the useful maximum on 6 free cores and 8 GB (about 10 posts/min), more makes it slower. Use 2-3 on a smaller Byparr machine. |
| `instagram.post_delay_ms` | int | `2000` | Pause a worker takes after each post. |
| `instagram.block_media` | bool | `true` | Byparr renders post pages without images, media and fonts: about 15% faster. The media are still downloaded in full resolution. Turn it off only with an old Byparr that does not support it. |
| `instagram.page_delay_ms` | int | `0` | Pause between feed pages. `0` keeps the default of 2.5-4 s. |
| `instagram.migrate_legacy` | `off` / `dry-run` / `delete` | `off` | What to do with the folders of the old StoryNavigation source, per account and only once that account's backlog is complete. See [Migration](#migrating-from-storynavigation). |
| `shopify.shops` | list of url | `[]` | Shop addresses (the public site, e.g. `https://www.zuiki.it`). Every product image of every shop is archived, each product once. |
| `shopify.concurrency` | int 1-10 | `4` | Products downloaded in parallel from the Shopify CDN. The images of one product are sequential. |
| `shopify.page_delay_ms` | int | `3000` | Pause between catalog pages (250 products each). |
| `thumbnails.enabled` | bool | `true` | Save a webp thumbnail (600 px wide, quality 75, never enlarged, EXIF rotation applied) of every image archived, in `thumbs/` next to it. A thumbnail error never fails the save. |
| `thumbnails.concurrency` | int 1-2 | `1` | Parallel jobs of the backfill (`mode: thumbs`). |
| `thumbnails.backfill_after_archive` | bool | `false` | After the archiving pass (`mode: archive`) keep creating the missing thumbnails of the existing archive until `thumbnails.stop_at`, with the same logic, lock and `thumbnails.concurrency` as `mode: thumbs`. See [Thumbnails](#thumbnails). |
| `thumbnails.stop_at` | `HH:MM` | — | Local time (24 h, the Home Assistant time zone, e.g. Europe/Rome: `07:30` is 07:30 on the wall clock, not UTC) at which the backfill stops by itself. `mode: thumbs`: the next occurrence of that time after the start; empty runs to the end. `backfill_after_archive`: today's time; required, and if it has already passed when the archive pass ends there is no backfill. |
| `mode` | `archive` / `thumbs` | `archive` | `thumbs` does not archive: it creates the missing thumbnails of the existing archive and exits. See [Thumbnails](#thumbnails). |
| `progress_interval_seconds` | int 5-3600 | `60` | How often the progress is logged and published to Home Assistant. |
| `log_level` | `debug` / `info` / `warning` / `error` | `info` | Minimum level written to the log. `debug` adds every feed page and every saved post. |
| `pinterest.queries` | list of str | `[]` | Seed Pinterest search queries. |
| `pinterest.depth` | int ≥ 1 | `1` | Levels to include (1-based). `0` fails fast. |
| `pinterest.max_images` | int | `50` | Pins archived per query. |
| `pinterest.max_queries` | int ≥ 1 | — | **Required** when queries are set. Total cap. |
| `request_delay_ms` | int | `1500` | Delay between requests/downloads. |
| `notify_empty` | bool | `false` | Discord message even with nothing new. |
| `discord_webhook_url` | url | — | Optional run-summary webhook. |
| `output_dir` | str | `/share/social-archiver` | Archive root. |
| `max_download_mb` | int | — | Per-file download cap (MB). |
| `byparr_url` | url | — | FlareSolverr-compatible solver base URL. **Required when Instagram accounts are set**: Pixnoy post pages can only be loaded through Byparr. Also needed for a Shopify shop behind Cloudflare (one request per shop and pass). |
| `byparr_timeout_ms` | int | — | App-side cap per solve. Pinterest solves the fast-settling home page; the slow cold start is covered by the compose healthcheck, so this can stay low. |
| `sources` | list of `instagram` / `pinterest` / `shopify` | `[]` | Sources a run archives; empty = all. Passed as `SA_SOURCES` (comma-separated). |

## Output

See the layout and traversal semantics in the main
[README](README.md#storage-layout). In short: Instagram uses a per-post layout
(`<date>_<pixnoy id>`, `source: pixnoy`);
Pinterest gets a per-query bucket with `query.yaml`, `related_searches.yaml`,
and one folder per pin. Shopify gets `shopify/<shop>/<date>_<product id>/` with
one file per image version (`<image id>_<version>.jpg`) and a `metadata.yaml`;
a replaced image keeps its old file next to the new one.

## Thumbnails

Every archived image gets a webp thumbnail in a `thumbs/` sub-folder of its
post or product folder, with the same name and the extension `.webp`:

```
instagram/<user>/<date>_<id>/001.jpg
instagram/<user>/<date>_<id>/thumbs/001.webp
shopify/<shop>/<date>_<product>/<image id>_<version>.jpg
shopify/<shop>/<date>_<product>/thumbs/<image id>_<version>.webp
```

Videos (`.mp4`) get none. `metadata.yaml` is not changed. The thumbnail is
written inside the `.partial` folder, so it joins the atomic commit of the post.
Item counts, dedup, resume and the MQTT statistics ignore `thumbs/`.

A file that cannot be decoded (for example a HEIF saved as `.jpg`) is logged as
a warning, counted in the end-of-run line, and leaves `thumbs/<name>.fail`. The
image itself is saved as usual and the backfill does not retry it. Delete the
`.fail` file to retry.

**Backfill for the existing archive.** Set `mode: thumbs` and start the addon
(from an automation, for example at 05:30 with `thumbnails.stop_at: "07:30"`).
It scans the archive, creates the missing thumbnails with one job
(`thumbnails.concurrency`, at most 2), logs `progress: done/total ... to do ...
img/s` every `progress_interval_seconds`, then exits when done or at `stop_at`.
There is no state file: an image is done when its thumbnail exists and is not
older than the image, so every start continues where the last one stopped, and a
thumbnail is written to a `.partial` file and renamed. Keep `mode: archive` for
the normal runs.

**Backfill after the archive pass.** Home Assistant cannot change an app's
`mode` from an automation, so for a nightly run keep `mode: archive`, set
`thumbnails.backfill_after_archive: true` and `thumbnails.stop_at` (for example
`07:30`), and start the app as usual (for example at 05:30). When the archive
pass ends, the log shows `archive pass done: thumbnail backfill phase starts,
until 07:30` and the lines of the backfill follow (`backfill after archive
summary` at the end). The archive pass is finished and reported (Discord, exit
code) before the backfill starts, and a backfill problem is only logged: it
never changes the result of the run. SIGTERM stops it like the archive pass.
`mode: thumbs` stays available for a manual run.

**Permissions.** The archiver sets umask 022 at start, so every folder it
creates (`.partial` folders, `thumbs/`) is 755 and every file 644, whatever the
container umask. Folders created before by another tool can be stricter (for
example 750/640 owned by root, then nginx answers 403): fix them once with
`find /share/social-archiver -type d -exec chmod 755 {} + && find /share/social-archiver -type f -exec chmod 644 {} +`.

**Lock.** Every run (archive or thumbs) takes `.social-archiver/thumbs.lock` and
refuses to start while another run holds it. The file is refreshed every 30 s;
one older than 5 minutes (a killed container) is taken over.

## Sources

- **Instagram:** public profiles via the [Pixnoy](https://www.pixnoy.com)
  mirror: the whole post history, then the new posts on each later pass.
  Feed pages need no Byparr; each post page does (one browser load per post).
  Details in the [README](README.md#instagram-backlog).
- **Shopify:** every product image of the configured shops, read from the
  public `/products.json` and the Shopify CDN. Byparr is asked once per shop and
  pass, only when the shop sits behind Cloudflare. The first pass downloads the
  whole catalog (zuiki.it: about 1,700 products, 24,000 images, 2.3 GB, around 20
  minutes); later passes only new products and new image versions. Details in
  the [README](README.md#shopify).
- **Pinterest:** search queries via the internal
  `/resource/BaseSearchResource/get/` JSON endpoint behind a Byparr session,
  following related searches breadth-first up to the configured `depth`.

## Upgrading: full_history

Since `instagram.full_history` exists, its default is `false` (latest posts
only). An installation that was archiving the whole history must set
`instagram.full_history: true` after the update: until then each pass only
fetches the first page and the backlog does not move. Nothing is lost: the
saved discovery state is kept, and the backlog resumes from where it stopped as
soon as the option is on.

## The first Instagram pass

This section is about `instagram.full_history: true`. With the default `false`
every pass only fetches the latest posts and takes a few minutes.

1. Add the accounts and `byparr_url`, set `instagram.full_history: true`, start
   the addon. It first discovers every
   account (about 30 minutes per 8000 posts), then downloads from one queue.
   Expect roughly 13 hours per 8000-post account at the default 4 workers.
2. Follow it in the addon log or in the Home Assistant sensors below.
3. You can stop it (and start it again) at any time: the cursor, the
   discovered posts and the downloaded folders are all kept, and the next start
   continues where it stopped.
4. Run it daily afterwards. A pass over an up-to-date account takes a few
   minutes.

Failures: a post that fails three times in one pass is left for the next pass.
A post that is gone from Pixnoy is counted as done.

## Home Assistant sensors (MQTT)

If an MQTT broker is available (for example the Mosquitto broker app) the addon
publishes the progress of the Instagram and Shopify runs through
[MQTT discovery](https://www.home-assistant.io/integrations/mqtt/#mqtt-discovery),
with the standard `homeassistant` prefix. The broker credentials are requested
from the Supervisor (`services: mqtt:want`): there is no MQTT option to fill in.
Without a broker the addon works as before and says so in the log. After
installing a broker, restart the addon.

A device **Social Archiver** appears with these entities:

| Entity | State |
|--------|-------|
| `sensor.social_archiver_instagram_status` | `idle`, `discovering`, `downloading`, `migrating`, `done`, `error` or `stopped` (see below); attribute `reason` when the run stopped early |
| `sensor.social_archiver_instagram_progress` | global percentage (0-100) |
| `sensor.social_archiver_instagram_eta` | expected finish time (timestamp), unknown until the pace is known |
| `sensor.social_archiver_instagram_time_remaining` | minutes left at the current pace |
| `sensor.social_archiver_instagram_posts_done` | posts downloaded in this pass |
| `sensor.social_archiver_instagram_posts_total` | posts to download in this pass, all accounts |
| `sensor.social_archiver_instagram_posts_failed` | posts given up in this pass |
| `sensor.social_archiver_instagram_accounts_failed` | accounts skipped in this pass; attribute `failed_accounts` (list) |
| `sensor.social_archiver_instagram_current_account` | account being processed (`none` when idle) |
| `sensor.social_archiver_instagram_<account>_progress` | percentage of one account; attributes `done`, `total`, `failed`, `already_archived`, `discovered`, `discovery_done`, `error` (why the account was skipped, else null) |

The Shopify run has the same set under the `shopify` prefix, one per shop
instead of one per account: `sensor.social_archiver_shopify_status`,
`_progress`, `_eta`, `_time_remaining`, `_products_done`, `_products_total`,
`_products_failed`, `_shops_failed` (attribute `failed_accounts` lists the
shops), `_current_shop` and `sensor.social_archiver_shopify_<shop>_progress`
(for example `..._shopify_zuiki_it_progress`; dots become `_`). The
percentage is `done / total` over the products to download in this pass.

Status values: `discovering`, `downloading` and `migrating` mean a run is going
on. `done` is a clean end; `error` an end with a skipped account or an early
stop (`reason`: the safety switch or Byparr down); `stopped` an end by SIGTERM;
`idle` only the first moments of a run. To avoid starting a second run, test
`status not in [discovering, downloading, migrating]`.

The percentage is `done / total`, where `total` is every post discovered for the
accounts minus the ones already archived. The ETA is the moving average of the
time between completed posts, times the posts left. Usernames with characters
other than letters, digits, `_` and `-` (for example `a.b`) get those replaced
in entity ids (`a_b`).

Values are retained and published every `progress_interval_seconds`. The addon
is a one-shot job: when it ends cleanly the sensors keep their final values
(`done` and 100 %). They go `unavailable` only if the addon dies without closing
(MQTT last will). Accounts removed from `instagram.accounts` lose their sensors
at the next start. Messages carry no password and the log never prints one.

Locally (no Supervisor) set `SA_MQTT_URL=mqtt://host:1883` (and optionally
`SA_MQTT_USERNAME` / `SA_MQTT_PASSWORD`).

## Migrating from StoryNavigation

Older versions archived Instagram through StoryNavigation, with
`<date>_<numeric id>` folders. Pixnoy uses its own ids, so the two cannot be
matched: when an account's Pixnoy backlog is complete, the old folders of that
account are simply deleted (a post only StoryNavigation had is lost).

1. Set `instagram.full_history: true` and let the first pass finish (status
   `done`, the account at 100 %). Without `full_history` the migration is
   ignored, because the whole history is never archived.
2. Set `instagram.migrate_legacy` to `dry-run`, start the addon and read the log:
   it lists, per account, the legacy folders it would delete. An account whose
   backlog is not complete is listed as `blocked` and nothing is deleted.
3. Set it to `delete` and run again. Then set it back to `off`.

Only folders whose `metadata.yaml` says `source: "instagram"` are deleted.
Pixnoy folders (`source: "pixnoy"`), folders without readable metadata and
`.partial` leftovers are never touched. Locally the same is
`node dist/index.mjs --dry-run` and `node dist/index.mjs --migrate-legacy`.

## Troubleshooting

- *"…thumbs.lock is held by …"*: another run (archive or thumbs) is active.
  Wait for it. After a crash the lock is taken over once it is 5 minutes old.
- *"sharp could not be loaded"*: the image lacks the sharp native module; no
  thumbnails are made, the archiving itself is unaffected.

- *"discovery failed, skipped this run: Cloudflare challenge encountered"* on a
  Shopify shop: the shop is behind Cloudflare and `byparr_url` is not set, or
  Byparr could not clear the challenge. Set `byparr_url`.
- *"download stopped for this run: the CDN refused 20 requests in a row"* (or
  "the CDN kept refusing …"): the Shopify safety switch. The next pass continues;
  if it repeats, lower `shopify.concurrency`.

- *"SA_BYPARR_URL is required for Instagram"*: set `byparr_url`.
- *"download stopped for this run: Pixnoy refused 20 requests in a row"* (or
  "… min of pauses"): the safety switch. Pixnoy is throttling; the next pass
  continues. If it repeats, lower `instagram.concurrency` and raise the delays.
- *"download stopped for this run: Byparr is not reachable"*: start Byparr or
  fix `byparr_url`.
- *"discovery failed, skipped this run: Profile unavailable … 21408"*: Pixnoy
  cannot serve that profile (unknown, private or unavailable there). The other
  accounts are not affected; it is retried once per pass.
- *Log keeps saying "rate limited by Pixnoy, all workers pause"*: Pixnoy is throttling.
  Lower `instagram.concurrency` to 1 and raise `instagram.post_delay_ms` and
  `instagram.page_delay_ms`.
- *"no Home Assistant sensors: …"*: no MQTT broker is available; the run is
  unaffected.
- *An account says `blocked` in the migration*: its backlog is not complete;
  run another pass (posts that failed are retried).
