#!/bin/sh
# shellcheck shell=dash
# ==============================================================================
# Social Archiver Web - read-only nginx for /share/social-archiver
#
#   1. Keep /run/health/ok in step with the share: it exists only while /share is
#      a mount point and /share/social-archiver is a readable directory. nginx
#      answers /health from it (200 "ok", otherwise 503), the HA watchdog polls it.
#   2. Run nginx in the foreground (config: /etc/nginx/nginx.conf).
# ==============================================================================
set -eu

SHARE_ROOT="${SHARE_ROOT:-/share}"
DATA_DIR="${DATA_DIR:-/share/social-archiver}"
HEALTH_DIR="${HEALTH_DIR:-/run/health}"
HEALTH_INTERVAL="${HEALTH_INTERVAL:-5}"

LOG_TAG="social-archiver-web"
# shellcheck source=log.sh
. "$(dirname "$0")/log.sh"

share_ok() {
    awk -v m="${SHARE_ROOT}" '$2 == m { found = 1 } END { exit !found }' /proc/mounts \
        && [ -d "${DATA_DIR}" ] && [ -r "${DATA_DIR}" ] && [ -x "${DATA_DIR}" ]
}

update_health() {
    if share_ok; then
        [ -f "${HEALTH_DIR}/ok" ] || printf 'ok\n' >"${HEALTH_DIR}/ok"
        return 0
    fi
    rm -f "${HEALTH_DIR}/ok"
    return 1
}

mkdir -p "${HEALTH_DIR}" /tmp/nginx
chmod 755 "${HEALTH_DIR}"

if update_health; then
    state="up"
    log_info "Serving ${DATA_DIR} read-only on port 8080"
else
    state="down"
    log_warn "${DATA_DIR} is not available: /health answers 503 until it is"
fi

(
    while sleep "${HEALTH_INTERVAL}"; do
        if update_health; then new="up"; else new="down"; fi
        if [ "${new}" != "${state}" ]; then
            if [ "${new}" = "up" ]; then
                log_info "${DATA_DIR} is available again"
            else
                log_warn "${DATA_DIR} is not available: /health answers 503"
            fi
            state="${new}"
        fi
    done
) &

exec nginx -c /etc/nginx/nginx.conf
