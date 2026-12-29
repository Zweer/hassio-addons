#!/bin/sh
# shellcheck shell=dash
# ==============================================================================
# Darkroom Ingest: starts the ingest server (dist/index.mjs).
#
# The server reads its options from /data/options.json itself (token, limits,
# log level) and refuses to start without a token of at least 16 characters.
# umask 022 is set by the server: folders 755, files 644, because the reader
# (Social Archiver Web, nginx) runs as another user.
# ==============================================================================
set -eu

LOG_TAG="darkroom-ingest"
# shellcheck source=log.sh
. "$(dirname "$0")/log.sh"

log_info "Starting the ingest server on port 8080"
exec node /app/dist/index.mjs
