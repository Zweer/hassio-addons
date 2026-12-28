# Social Archiver Web

Read-only [nginx](https://nginx.org) that serves the images archived by the
**Social Archiver** addon (`/share/social-archiver`) to a web portal (readechoes).
It has no options: install it, start it, point the portal at it.

## Network model (read this first)

**The addon does NO authentication.** Anyone who can reach the port can read every
image in the archive. It is meant to sit behind **cloudflared with Cloudflare
Access**, which authenticates the visitors; the owner sets up that bridge to the
public network (tunnel route and Access policy) separately. **Never expose the
port directly on the Internet** (no router port forward, no public IP).

nginx listens on `0.0.0.0:8080` inside the container, and the addon publishes it
on **host TCP port 8085** with Home Assistant's standard port mapping
(`ports: 8080/tcp: 8085`; 8080 is often taken, e.g. by RomM). To use another
host port, change it in the addon's **Network** section; there is no `port`
option. The container port stays 8080: from other addons or from cloudflared
running on the Home Assistant network use the internal address
`http://<slug>:8080` (the addon's hostname on the Home Assistant network),
not the host port. The port is reachable on every host interface: the home LAN
and the tailnet as well, in plain HTTP. Use it only on networks you trust.

Home Assistant's **watchdog** polls `http://[HOST]:[PORT:8080]/health` (`[PORT:8080]` is replaced by the host port mapped to container port 8080, so it follows the Network section) and
restarts the addon if it stops answering with a success status.

## URLs

| Request | Answer |
|---------|--------|
| `GET`/`HEAD /health` | `200 ok` only while `/share` is mounted and `/share/social-archiver` is a readable directory, otherwise `503` (state refreshed every 5 s) |
| `GET`/`HEAD /files/<path>` | The file at `/share/social-archiver/<path>`, if it is an image |
| anything else | `404`; other methods: `405` |

Example: `/files/shopify/zuiki.it/2026-12-25_123/456_1.jpg`.

Thumbnails are produced by Social Archiver, not by this addon. By convention the
thumbnail of an image is in the `thumbs/` subfolder of the same folder, with the
same name and the `.webp` extension:

- `/files/shopify/zuiki.it/2026-12-25_123/thumbs/456_1.webp`
- Instagram/Pinterest: `/files/<...>/<post folder>/thumbs/001.webp`

## What is served

- Only the extensions `jpg`, `jpeg`, `png`, `webp` and `gif`. Everything else
  (`*.yaml`, `state.json`, `*.partial` files and folders, `*.fail`, lock files, videos) answers `404`.
- Nothing with a dot-name (`.social-archiver`, hidden files), no directory
  listing, no symbolic links, nothing outside `/share/social-archiver`. Path
  traversal (`..`, `%2e%2e`, double encoding) is rejected.
- The share is mapped **read-only** (`read_only: true`); the addon asks for no
  extra privileges.
- `ETag`, `Last-Modified`, `Range`/`206` and `304` work out of the box;
  responses carry `Cache-Control: public, max-age=31536000, immutable` (the
  file names contain an id and a version) and `X-Content-Type-Options: nosniff`.
- One nginx worker, `sendfile`, a few MB of RAM. No access log (URLs may carry
  sensitive query strings); the log shows start/stop of the share and nginx
  errors at warn level.

## Serving videos (mp4)

Not served yet. To add them, edit `nginx.conf` (`social-archiver-web/`): add `mp4`
to the extension list of the `/files/` location
(`jpg|jpeg|png|webp|gif|mp4`). `Range` is already handled, which video players
need. Also update the tests in `tests/test.sh` (the `clip.mp4` case).

## Tests

`social-archiver-web/tests/test.sh` builds the image and checks the contract
(status codes, headers, traversal attempts, `/health` with and without the
share) against a temporary share. It needs Docker and curl; CI runs it on pull
requests.

## Installation

Add this repository to your Home Assistant addon store, install **Social
Archiver Web** and start it. Social Archiver must have written
`/share/social-archiver` for `/health` to answer `200`.
