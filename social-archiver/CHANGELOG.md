# Changelog

## [0.3.4](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.3.3...social-archiver-v0.3.4) (2026-12-28)


### Features

* **social-archiver:** thumbnail backfill after the archive pass and fixed 755/644 permissions ([#145](https://github.com/Zweer/hassio-addons/issues/145)) ([3300c1c](https://github.com/Zweer/hassio-addons/commit/3300c1cfb5c06fbfea89331e8c49623251588b7a))

## [0.3.3](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.3.2...social-archiver-v0.3.3) (2026-12-28)


### Features

* **social-archiver:** webp thumbnails of the archived images, inline and as a backfill mode ([#140](https://github.com/Zweer/hassio-addons/issues/140)) ([309fe53](https://github.com/Zweer/hassio-addons/commit/309fe53461520b585f311f85abf8b0e242b3344a))

## [0.3.2](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.3.1...social-archiver-v0.3.2) (2026-12-25)


### Bug Fixes

* **social-archiver:** update @zweer/shopify-client to 1.0.1 so a 429 tries Byparr first ([#134](https://github.com/Zweer/hassio-addons/issues/134)) ([47a01db](https://github.com/Zweer/hassio-addons/commit/47a01db11ad00bda3a6118e32100db67d6f9ca55))

## [0.3.1](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.3.0...social-archiver-v0.3.1) (2026-12-23)


### Features

* **social-archiver:** add the Shopify source, every product image of a shop ([#133](https://github.com/Zweer/hassio-addons/issues/133)) ([2eda8ed](https://github.com/Zweer/hassio-addons/commit/2eda8edde667bfd3307bf506aec81f10d1104011))


### Bug Fixes

* **social-archiver:** local runs use the shared Byparr and the host time zone ([#131](https://github.com/Zweer/hassio-addons/issues/131)) ([bb3d825](https://github.com/Zweer/hassio-addons/commit/bb3d825e2fc5d4be719e7c009b96c25fe819529d))

## [0.3.0](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.2.2...social-archiver-v0.3.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **social-archiver:** instagram.full_history defaults to false. An installation that archives the whole history must set instagram.full_history: true after the update; until then every pass fetches only the first page and the backlog does not move (its state is kept and resumes as soon as the option is on).

### Features

* **social-archiver:** choose latest posts or the whole history, 4 Byparr sessions ([#129](https://github.com/Zweer/hassio-addons/issues/129)) ([4375e7f](https://github.com/Zweer/hassio-addons/commit/4375e7fca0748056188526ba9c64482bb17dcf4f))

## [0.2.2](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.2.1...social-archiver-v0.2.2) (2026-12-23)


### Features

* **social-archiver:** faster Byparr page loads with block_media ([#127](https://github.com/Zweer/hassio-addons/issues/127)) ([8f8adc1](https://github.com/Zweer/hassio-addons/commit/8f8adc1b3729b1f210688ed7fe3987c58910d085))

## [0.2.1](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.2.0...social-archiver-v0.2.1) (2026-12-23)


### Features

* **social-archiver:** readable logs, failing accounts and a download safety switch ([#114](https://github.com/Zweer/hassio-addons/issues/114)) ([387850d](https://github.com/Zweer/hassio-addons/commit/387850d6927411b15b4a1b2060727671da333660))

## [0.2.0](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.1.5...social-archiver-v0.2.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **social-archiver:** the instagram_timeout_ms, instagram_retries, retry_passes and retry_pause_ms options are removed, and byparr_url is required for Instagram. New options: instagram.concurrency, instagram.post_delay_ms, instagram.page_delay_ms, instagram.migrate_legacy, progress_interval_seconds.

### Features

* **social-archiver:** archive the full Instagram history through Pixnoy ([#112](https://github.com/Zweer/hassio-addons/issues/112)) ([3ea6ecd](https://github.com/Zweer/hassio-addons/commit/3ea6ecd5a92abb8ac6653a078299553483274211))

## [0.1.5](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.1.4...social-archiver-v0.1.5) (2026-12-19)


### Bug Fixes

* **social-archiver:** config validation, translations, deps to latest ([#100](https://github.com/Zweer/hassio-addons/issues/100)) ([f56a563](https://github.com/Zweer/hassio-addons/commit/f56a563857833b80f9033fb7e73e2a3aa5d4b1e6))

## [0.1.4](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.1.3...social-archiver-v0.1.4) (2026-12-15)


### Bug Fixes

* **social-archiver:** recreate archiver container on every make run ([#96](https://github.com/Zweer/hassio-addons/issues/96)) ([3ccf5e0](https://github.com/Zweer/hassio-addons/commit/3ccf5e06cdd302fa54f735e3caaa7fc9e2a8652f))

## [0.1.3](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.1.2...social-archiver-v0.1.3) (2026-12-11)


### Features

* **social-archiver:** retry failed saves, fix recovered label, source selection ([#89](https://github.com/Zweer/hassio-addons/issues/89)) ([2a81fb0](https://github.com/Zweer/hassio-addons/commit/2a81fb082522a7a370648e530332127725b7d47a))

## [0.1.2](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.1.1...social-archiver-v0.1.2) (2026-12-11)


### Features

* **social-archiver:** report failed saves to Discord and dedup pins across runs ([#86](https://github.com/Zweer/hassio-addons/issues/86)) ([4ce9af8](https://github.com/Zweer/hassio-addons/commit/4ce9af8410b5a20efcad7bb125a8d08e74fcf012))
* **social-archiver:** reuse the StoryNavigation session across accounts ([#87](https://github.com/Zweer/hassio-addons/issues/87)) ([b4e004b](https://github.com/Zweer/hassio-addons/commit/b4e004be4ae012494f63e1c8fdfb70d4ce9f21f5))

## [0.1.1](https://github.com/Zweer/hassio-addons/compare/social-archiver-v0.1.0...social-archiver-v0.1.1) (2026-12-11)


### Features

* **social-archiver:** new multi-source archiver addon (Instagram + Pinterest) ([6f3d077](https://github.com/Zweer/hassio-addons/commit/6f3d077aeeab19ef12548c694d39e71b0031f650))
* **social-archiver:** retry/timeout options and second pass for failed accounts ([#85](https://github.com/Zweer/hassio-addons/issues/85)) ([b9fb02d](https://github.com/Zweer/hassio-addons/commit/b9fb02d01836dc9800438929d6986e63c0150ab5))


### Bug Fixes

* **social-archiver:** attach preview images to the summary instead of per-query threads ([6e1672d](https://github.com/Zweer/hassio-addons/commit/6e1672da06b71f4f7d9a2051e62740af02b3a5fd))
* **social-archiver:** make Pinterest scraping fill queries and survive flaky sessions ([889af45](https://github.com/Zweer/hassio-addons/commit/889af452e713c9087f44232b33b90e09aa8a6ae7))
* **social-archiver:** render Discord summary as bulleted lines ([abcb9e0](https://github.com/Zweer/hassio-addons/commit/abcb9e04f7ca33012066127d554f2b1ff36596c3))


### Performance

* **social-archiver:** share one Byparr session per run from the home page ([a51fb1e](https://github.com/Zweer/hassio-addons/commit/a51fb1e0f73a07efc97c05b7037a26b7364a1c1c))

## 0.1.0 (Phase A)

- Initial scaffold of the multi-source `social-archiver` addon, built on a
  source-agnostic `IngestProvider` / `IngestItem` / `IngestCollection`
  abstraction (`collection → item`, generalizing `account → post`).
- **Instagram** source working end to end via `@zweer/storynavigation-client`
  (account → posts; images, videos, carousels; Byparr/Cloudflare support). Keeps
  `instagram-archiver`'s on-disk layout exactly.
- **Pinterest** source present as a stub (interface implemented, `kind: 'query'`,
  returns an empty collection and logs a "not yet implemented" notice). The real
  scraping lands in Phase B.
- Orchestrator runs Instagram over its accounts and drives Pinterest with a
  seed-first BFS traversal honoring `depth`, `max_queries` (required) and
  in-memory per-run pin dedup. `depth=0` is a fail-fast config error.
- Storage supports both layouts: `instagram/<user>/<date>_<id>/` and
  `pinterest/<query-slug>/<pinid>/` plus per-query `query.yaml` and
  `related_searches.yaml` (always written). Atomic `.partial`-then-rename
  commit, zero-padded media filenames, `metadata.yaml` with a provider-supplied
  canonical URL.
- Discord summary grouped by source.
- `local/` Docker Compose + Makefile + `.env.example` + file-based lists
  mirroring `instagram-archiver/local`, adapted to the `SA_` env prefix.
- Low runtime footprint: `node:24-alpine`, prebuilt minified self-contained
  `dist/index.mjs`, plain `node` at runtime, one pass then exit.
