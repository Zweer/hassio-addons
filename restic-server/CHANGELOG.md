# Changelog

## [3.1.1](https://github.com/Zweer/hassio-addons/compare/restic-server-v3.1.0...restic-server-v3.1.1) (2026-12-23)


### Bug Fixes

* **restic-server:** log in the shared format ([a68f631](https://github.com/Zweer/hassio-addons/commit/a68f631789423b7fcbd5975e072d23d748730f5a))

## [3.1.0](https://github.com/Zweer/hassio-addons/compare/restic-server-v3.0.0...restic-server-v3.1.0) (2026-12-21)


### Features

* **restic-server:** publish per-user backup status to Home Assistant over MQTT discovery ([#110](https://github.com/Zweer/hassio-addons/issues/110)) ([35ad94b](https://github.com/Zweer/hassio-addons/commit/35ad94bdf53ceb9d451694de7b052c99588103d2))

## [3.0.0](https://github.com/Zweer/hassio-addons/compare/restic-server-v2.0.0...restic-server-v3.0.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **restic-server:** the `listen_address` and `port` options and host_network are removed. The port is now published on all host interfaces (tailnet and home LAN); change the host port from the addon Network section. Access is protected by REST passwords, append-only mode, private repositories and client-side encryption. Existing `users` are preserved: Home Assistant drops options that are no longer in the schema.

### Bug Fixes

* **restic-server:** publish the port with the standard mapping instead of host network ([#107](https://github.com/Zweer/hassio-addons/issues/107)) ([b32075b](https://github.com/Zweer/hassio-addons/commit/b32075b23742ca2869640b63eec704b0fd1d65a2))

## [2.0.0](https://github.com/Zweer/hassio-addons/compare/restic-server-v1.0.0...restic-server-v2.0.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **restic-server:** the `username`, `password` and `repository_password` options are removed in favour of `users`. Existing configurations must be rewritten as a `users` list.

### Features

* **restic-server:** support multiple users with a private repository each ([#105](https://github.com/Zweer/hassio-addons/issues/105)) ([87ee020](https://github.com/Zweer/hassio-addons/commit/87ee020fd33572e738f0b1a9590952f794de0ffb))

## 1.0.0 (2026-12-20)


### Features

* **restic-server:** add append-only restic REST server addon with local prune ([#102](https://github.com/Zweer/hassio-addons/issues/102)) ([fe8b27c](https://github.com/Zweer/hassio-addons/commit/fe8b27cdd8618f7a9ed4130464b28673284c076f))
