# Darkroom Ingest

Write-only ingest service for **Darkroom**, the image engine. Darkroom sends the
originals of its images with `PUT`, the addon stores them in
`/share/social-archiver/darkroom/`, and **Social Archiver Web** (the read-only
nginx) serves them from there like every other archived image
(`/files/darkroom/<path>`). The contract is in Darkroom's
`docs/pi-write-contract.md`.

## Network model (read this first)

- The addon publishes its port on **host TCP port 8086** (container port 8080;
  change the host port in the addon's **Network** section if 8086 is taken).
- It is meant to be reached **over the tailnet only**, directly
  (`http://<pi tailnet ip>:8086`). It is **not** behind Cloudflare Access and has
  no cloudflared route: add none. Never forward the port on the router.
- Home Assistant publishes the port on every host interface, so it is also open
  on the home LAN, in plain HTTP. Two things protect it: the **bearer token** and
  a **Tailscale ACL** that lets only Darkroom's machine (the VPS) reach port 8086
  on the Pi. Set both.
- The token travels in clear text on the tailnet link, which WireGuard encrypts.

## Options

| Option | Default | Meaning |
|--------|---------|---------|
| `token` | none | Shared secret, `Authorization: Bearer <token>`. Required, at least 16 characters: the addon does not start without it. Compared in constant time. Generate one with `openssl rand -hex 32` |
| `max_upload_mb` | 200 | Largest single file (413 above) |
| `max_total_gb` | 10 | Cap for the whole `darkroom/` folder (507 above) |
| `min_free_gb` | 2 | Free space that must stay on the share after an upload (507 below) |
| `log_level` | info | `debug`, `info`, `warning`, `error` |

## `PUT /files/darkroom/<path>`

| Request header | |
|----------------|--|
| `Authorization: Bearer <token>` | required |
| `Content-Length` | required (no chunked uploads) |
| `X-Content-SHA256: <64 hex>` | required, checked against the bytes the server received |
| `If-None-Match: *` | accepted; the server never overwrites anyway |

The body is streamed to `<name>.<random>.partial` next to the destination, hashed
while it arrives, flushed to disk, then `link()`ed to its final name (`link`
fails if the file exists, so nothing is ever overwritten, even by two uploads of
the same path at once) and the `.partial` is removed. The reader never serves
`.partial` files.

| Answer | Meaning |
|--------|---------|
| `201` | Created. `X-Content-SHA256` is the hash of the stored file |
| `412` | A file is already at that path, never touched. `X-Content-SHA256` is the hash of the existing file: the same as yours means the upload had already succeeded |
| `400` | Bad path or extension, missing or malformed `X-Content-SHA256`, empty body, or the hash of the received bytes differs from the header (a damaged upload: send it again) |
| `401` | Missing or wrong token |
| `404` | The path is not under `/files/darkroom/` |
| `405` | Any method other than `PUT` (there is **no** `DELETE`) |
| `411` | No `Content-Length` |
| `413` | Larger than `max_upload_mb` |
| `429` | Two uploads are already running (`Retry-After: 5`) |
| `503` | `/share/social-archiver` is not available |
| `507` | `darkroom/` would pass `max_total_gb`, the share would drop below `min_free_gb`, or the disk is full |

Accepted paths: `jpg`, `jpeg`, `png`, `webp`, `gif` only (any case). Refused: `..`,
empty segments, dot-files and dot-folders, any component ending in `.partial`,
query strings, backslashes and control characters (also when escaped), names over
200 bytes, and anything that would pass through a symbolic link. Folders are
created as needed.

`GET`/`HEAD /health` answers `200 ok` while `/share/social-archiver` is a
directory, otherwise `503` (the Home Assistant watchdog polls it). It needs no
token.

## What it does to the share

- The share is mapped **read-write**, because Home Assistant cannot map a
  subfolder. The code writes only under `/share/social-archiver/darkroom/` and
  never reads, lists or deletes anything else. It does not change files it did
  not create.
- Folders `755`, files `644` (umask 022), so the reader, which runs as another
  user, can serve them.
- At start and every 10 minutes it removes `*.partial` files older than one hour
  (uploads cut in the middle). It never removes anything else.
- It runs as root in its container, like Social Archiver.

## If the token leaks

Whoever has it can add new images under `darkroom/` (up to the cap and the
free-space floor), and nothing else: they cannot overwrite, delete or read
files, or write outside `darkroom/`. Change the `token` option, restart the
addon, update `DARKROOM_PI_WRITE_TOKEN` in Darkroom.

## Tests

`darkroom-ingest/test/` (vitest, `npm test`) covers the server and `tests/test.sh`
builds the image and checks the HTTP contract with curl against a temporary share
(needs Docker and curl). CI runs both on pull requests.

## Installation

Add this repository to your Home Assistant addon store, install **Darkroom
Ingest**, set `token`, start it. Then in the Tailscale admin console allow the VPS
to reach `<pi>:8086`, and from the VPS check `curl http://<pi tailnet ip>:8086/health`.
