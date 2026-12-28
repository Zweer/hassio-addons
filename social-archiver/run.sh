#!/usr/bin/env bash
set -euo pipefail

# ─── Detect environment: Hassio or local Docker ──────────────────────────────
HASSIO_CONFIG="/data/options.json"
LOCAL_ENV="/app/.env"

if [ -f "$HASSIO_CONFIG" ]; then
  echo "[social-archiver] Running on Hassio — reading config from options.json"

  # instagram.accounts[] → SA_INSTAGRAM_ACCOUNTS (JSON array string)
  export SA_INSTAGRAM_ACCOUNTS
  SA_INSTAGRAM_ACCOUNTS=$(jq -rc '.instagram.accounts // []' "$HASSIO_CONFIG")

  # instagram.* → SA_INSTAGRAM_*
  export SA_INSTAGRAM_FULL_HISTORY
  SA_INSTAGRAM_FULL_HISTORY=$(jq -r '.instagram.full_history // false' "$HASSIO_CONFIG")

  export SA_INSTAGRAM_CONCURRENCY
  SA_INSTAGRAM_CONCURRENCY=$(jq -r '.instagram.concurrency // 4' "$HASSIO_CONFIG")

  export SA_INSTAGRAM_POST_DELAY_MS
  SA_INSTAGRAM_POST_DELAY_MS=$(jq -r '.instagram.post_delay_ms // 2000' "$HASSIO_CONFIG")

  export SA_INSTAGRAM_BLOCK_MEDIA
  SA_INSTAGRAM_BLOCK_MEDIA=$(jq -r 'if .instagram.block_media == null then true else .instagram.block_media end' "$HASSIO_CONFIG")

  export SA_INSTAGRAM_PAGE_DELAY_MS
  SA_INSTAGRAM_PAGE_DELAY_MS=$(jq -r '.instagram.page_delay_ms // empty' "$HASSIO_CONFIG")

  export SA_INSTAGRAM_MIGRATE
  SA_INSTAGRAM_MIGRATE=$(jq -r '.instagram.migrate_legacy // "off"' "$HASSIO_CONFIG")

  export SA_LOG_LEVEL
  SA_LOG_LEVEL=$(jq -r '.log_level // "info"' "$HASSIO_CONFIG")

  export SA_PROGRESS_INTERVAL_SECONDS
  SA_PROGRESS_INTERVAL_SECONDS=$(jq -r '.progress_interval_seconds // 60' "$HASSIO_CONFIG")

  # pinterest.* → SA_PINTEREST_*
  export SA_PINTEREST_QUERIES
  SA_PINTEREST_QUERIES=$(jq -rc '.pinterest.queries // []' "$HASSIO_CONFIG")

  export SA_PINTEREST_DEPTH
  SA_PINTEREST_DEPTH=$(jq -r '.pinterest.depth // 1' "$HASSIO_CONFIG")

  export SA_PINTEREST_MAX_IMAGES
  SA_PINTEREST_MAX_IMAGES=$(jq -r '.pinterest.max_images // 50' "$HASSIO_CONFIG")

  export SA_PINTEREST_MAX_QUERIES
  SA_PINTEREST_MAX_QUERIES=$(jq -r '.pinterest.max_queries // empty' "$HASSIO_CONFIG")

  # shopify.* → SA_SHOPIFY_*
  export SA_SHOPIFY_SHOPS
  SA_SHOPIFY_SHOPS=$(jq -rc '.shopify.shops // []' "$HASSIO_CONFIG")

  export SA_SHOPIFY_CONCURRENCY
  SA_SHOPIFY_CONCURRENCY=$(jq -r '.shopify.concurrency // 4' "$HASSIO_CONFIG")

  export SA_SHOPIFY_PAGE_DELAY_MS
  SA_SHOPIFY_PAGE_DELAY_MS=$(jq -r 'if .shopify.page_delay_ms == null then 3000 else .shopify.page_delay_ms end' "$HASSIO_CONFIG")

  # thumbnails.* and mode → SA_THUMBNAILS_*, SA_MODE
  export SA_THUMBNAILS_ENABLED
  SA_THUMBNAILS_ENABLED=$(jq -r 'if .thumbnails.enabled == null then true else .thumbnails.enabled end' "$HASSIO_CONFIG")

  export SA_THUMBNAILS_CONCURRENCY
  SA_THUMBNAILS_CONCURRENCY=$(jq -r '.thumbnails.concurrency // 1' "$HASSIO_CONFIG")

  export SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE
  SA_THUMBNAILS_BACKFILL_AFTER_ARCHIVE=$(jq -r '.thumbnails.backfill_after_archive // false' "$HASSIO_CONFIG")

  export SA_THUMBNAILS_STOP_AT
  SA_THUMBNAILS_STOP_AT=$(jq -r '.thumbnails.stop_at // empty' "$HASSIO_CONFIG")

  export SA_MODE
  SA_MODE=$(jq -r '.mode // "archive"' "$HASSIO_CONFIG")

  # shared options
  export SA_DISCORD_WEBHOOK_URL
  SA_DISCORD_WEBHOOK_URL=$(jq -r '.discord_webhook_url // empty' "$HASSIO_CONFIG")

  export SA_REQUEST_DELAY_MS
  SA_REQUEST_DELAY_MS=$(jq -r '.request_delay_ms // 1500' "$HASSIO_CONFIG")

  export SA_NOTIFY_EMPTY
  SA_NOTIFY_EMPTY=$(jq -r '.notify_empty // false' "$HASSIO_CONFIG")

  export SA_OUTPUT_DIR
  SA_OUTPUT_DIR=$(jq -r '.output_dir // "/share/social-archiver"' "$HASSIO_CONFIG")

  export SA_MAX_DOWNLOAD_MB
  SA_MAX_DOWNLOAD_MB=$(jq -r '.max_download_mb // empty' "$HASSIO_CONFIG")

  export SA_BYPARR_URL
  SA_BYPARR_URL=$(jq -r '.byparr_url // empty' "$HASSIO_CONFIG")

  export SA_BYPARR_TIMEOUT_MS
  SA_BYPARR_TIMEOUT_MS=$(jq -r '.byparr_timeout_ms // empty' "$HASSIO_CONFIG")

  export SA_SOURCES
  SA_SOURCES=$(jq -r '(.sources // []) | join(",")' "$HASSIO_CONFIG")

elif [ -f "$LOCAL_ENV" ]; then
  echo "[social-archiver] Running locally — reading config from .env"
  while IFS= read -r line; do
    line="${line%%#*}"
    line="${line#"${line%%[![:space:]]*}"}"
    [ -z "$line" ] && continue
    export "$line"
  done < "$LOCAL_ENV"
else
  echo "[ERROR] No config found — need /data/options.json (Hassio) or /app/.env (local)" >&2
  exit 1
fi

# ─── Runner selection ────────────────────────────────────────────────────────
# Prefer the pre-built, self-contained bundle (plain node — lowest memory).
# Fall back to tsx only for local source-tree development.
if [ -f "/app/dist/index.mjs" ]; then
  ENTRY="/app/dist/index.mjs"
  RUNNER="node"
elif [ -f "/app/src/index.ts" ]; then
  ENTRY="/app/src/index.ts"
  RUNNER="npx tsx"
else
  echo "[ERROR] No entrypoint found (dist/index.mjs or src/index.ts)" >&2
  exit 1
fi

if [ "${SA_MODE:-archive}" = "thumbs" ]; then
  echo "[social-archiver] Starting the thumbnail backfill (stops by itself when done or at thumbnails.stop_at)…"
else
  echo "[social-archiver] Starting one archive pass (the first Instagram or Shopify pass can take hours)…"
fi
exec $RUNNER "$ENTRY" "$@"
