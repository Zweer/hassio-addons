# Changelog

## [2.0.0](https://github.com/Zweer/hassio-addons/compare/restic-server-v1.0.0...restic-server-v2.0.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **restic-server:** the `username`, `password` and `repository_password` options are removed in favour of `users`. Existing configurations must be rewritten as a `users` list.

### Features

* **restic-server:** support multiple users with a private repository each ([#105](https://github.com/Zweer/hassio-addons/issues/105)) ([87ee020](https://github.com/Zweer/hassio-addons/commit/87ee020fd33572e738f0b1a9590952f794de0ffb))

## 1.0.0 (2026-12-20)


### Features

* **restic-server:** add append-only restic REST server addon with local prune ([#102](https://github.com/Zweer/hassio-addons/issues/102)) ([fe8b27c](https://github.com/Zweer/hassio-addons/commit/fe8b27cdd8618f7a9ed4130464b28673284c076f))
