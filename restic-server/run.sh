#!/usr/bin/env bash
# shellcheck shell=bash
# ==============================================================================
# Restic Server - append-only restic REST server + scheduled local prune
#
#   1. Read the HA addon options from /data/options.json.
#   2. Refuse to start without a REST password; refuse wildcard listen addresses.
#   3. Build the htpasswd file (bcrypt) from username/password.
#   4. Start the scheduler (daily forget+prune, weekly check) in the background.
#   5. Run rest-server in the foreground (--append-only --private-repos),
#      restarting it if it exits (e.g. tailnet interface not up yet).
#
# SECRETS: never `set -x`, never put a password on a command line. The REST
# password reaches htpasswd on stdin; the repository password reaches restic via
# RESTIC_PASSWORD_FILE.
# ==============================================================================
set -euo pipefail
set +x

OPTIONS_FILE="${OPTIONS_FILE:-/data/options.json}"
DATA_DIR="${DATA_DIR:-/share/restic}"
HTPASSWD_FILE="${HTPASSWD_FILE:-/data/htpasswd}"
REPO_PW_FILE="${REPO_PW_FILE:-/run/restic-repo-password}"
SCHEDULER_POLL="${SCHEDULER_POLL:-30}"

# --- Logging ------------------------------------------------------------------
_log() {
    local level="$1"; shift
    printf '%s [restic-server] %-6s %s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')" "${level}" "$*"
}
info()  { _log INFO "$@"; }
warn()  { _log WARN "$@"; }
error() { _log ERROR "$@" >&2; }
die()   { error "$@"; exit 1; }

opt() { jq -r --arg k "$1" --arg d "${2:-}" 'if .[$k] == null then $d else .[$k] end | tostring' "${OPTIONS_FILE}"; }

# --- Options ------------------------------------------------------------------
LISTEN_ADDRESS="$(opt listen_address 100.80.170.59)"
PORT="$(opt port 8000)"
USERNAME="$(opt username nidorino)"
PASSWORD="$(opt password '')"
REPO_PASSWORD="$(opt repository_password '')"
PRUNE_ENABLED="$(opt prune_enabled true)"
PRUNE_TIME="$(opt prune_time 04:30)"
TIMEZONE="$(opt timezone Europe/Rome)"

# --- Validation ---------------------------------------------------------------
if [ -z "${PASSWORD}" ]; then
    die "The 'password' option is empty. Set a password for REST user '${USERNAME}' in the addon configuration, then start the addon again."
fi
if ! [[ "${USERNAME}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; then
    die "Invalid 'username': use letters, digits, '.', '_' or '-' (max 64 chars)."
fi
if [ "$(printf '%s' "${PASSWORD}" | wc -c)" -gt 72 ]; then
    die "The 'password' option is longer than 72 bytes (bcrypt limit)."
fi
case "${LISTEN_ADDRESS}" in
    ''|0.0.0.0|::|'[::]'|'*')
        die "Refusing to listen on a wildcard address ('${LISTEN_ADDRESS}'): it would expose the server on the LAN. Set 'listen_address' to this host's tailnet IP." ;;
esac
if ! [[ "${LISTEN_ADDRESS}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    die "Invalid 'listen_address' '${LISTEN_ADDRESS}': expected an IPv4 address."
fi
if ! [[ "${PRUNE_TIME}" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; then
    die "Invalid 'prune_time' '${PRUNE_TIME}': expected HH:MM (24h)."
fi
if [ ! -e "/usr/share/zoneinfo/${TIMEZONE}" ]; then
    die "Unknown 'timezone' '${TIMEZONE}'."
fi

REPO_DIR="${DATA_DIR}/${USERNAME}"
mkdir -p "${DATA_DIR}"

# --- htpasswd -----------------------------------------------------------------
umask 077
printf '%s' "${PASSWORD}" | htpasswd -iBc "${HTPASSWD_FILE}" "${USERNAME}" >/dev/null 2>&1 \
    || die "Could not generate the htpasswd file."
unset PASSWORD
info "Auth: htpasswd generated for user '${USERNAME}'."

# --- Scheduled maintenance ----------------------------------------------------
# Runs restic directly on the repository directory (not via rest-server), so the
# append-only restriction on the HTTP side does not apply.
run_restic() {
    # $1 = label, rest = restic args
    local label="$1"; shift
    info "${label}: starting"
    # pipefail makes the pipeline fail when restic fails.
    if restic --no-cache -r "${REPO_DIR}" "$@" 2>&1 | sed 's/^/    /'; then
        info "${label}: OK"; return 0
    fi
    error "${label}: FAILED (see output above)"
    return 1
}

maintenance() {
    local dow="$1"
    if [ ! -f "${REPO_DIR}/config" ]; then
        warn "Maintenance skipped: no restic repository at '${REPO_DIR}' yet (run 'restic init' from the client first)."
        return 0
    fi
    run_restic "forget+prune" forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune || true
    if [ "${dow}" = "7" ]; then
        run_restic "check" check || true
    fi
}

scheduler() {
    local last_day="" now day dow
    info "Scheduler: prune daily at ${PRUNE_TIME} ${TIMEZONE}, check every Sunday after the prune."
    while true; do
        now="$(TZ="${TIMEZONE}" date '+%H:%M')"
        day="$(TZ="${TIMEZONE}" date '+%Y-%m-%d')"
        dow="$(TZ="${TIMEZONE}" date '+%u')"
        if [ "${now}" = "${PRUNE_TIME}" ] && [ "${day}" != "${last_day}" ]; then
            last_day="${day}"
            maintenance "${dow}"
        fi
        sleep "${SCHEDULER_POLL}"
    done
}

SCHED_PID=""
if [ "${PRUNE_ENABLED}" != "true" ]; then
    info "Scheduled prune is disabled (prune_enabled: false)."
elif [ -z "${REPO_PASSWORD}" ]; then
    warn "Scheduled prune DISABLED: 'repository_password' is empty. Set it to the restic repository password to enable forget/prune/check."
else
    printf '%s' "${REPO_PASSWORD}" > "${REPO_PW_FILE}"
    export RESTIC_PASSWORD_FILE="${REPO_PW_FILE}"
    unset RESTIC_PASSWORD
    scheduler &
    SCHED_PID=$!
fi
unset REPO_PASSWORD

# --- rest-server --------------------------------------------------------------
RS_PID=""
cleanup() {
    info "Stopping..."
    [ -n "${RS_PID}" ] && kill "${RS_PID}" 2>/dev/null || true
    if [ -n "${SCHED_PID}" ]; then
        pkill -P "${SCHED_PID}" 2>/dev/null || true
        kill "${SCHED_PID}" 2>/dev/null || true
    fi
    exit 0
}
trap cleanup TERM INT

info "Data: ${DATA_DIR} (repository for '${USERNAME}': ${REPO_DIR})"
info "Mode: append-only, private repositories."
info "Listening on http://${LISTEN_ADDRESS}:${PORT}/${USERNAME}/"

delay=5
while true; do
    started="$(date +%s)"
    rest-server \
        --path "${DATA_DIR}" \
        --htpasswd-file "${HTPASSWD_FILE}" \
        --listen "${LISTEN_ADDRESS}:${PORT}" \
        --append-only \
        --private-repos &
    RS_PID=$!
    rc=0
    wait "${RS_PID}" || rc=$?
    RS_PID=""
    # A signal handled by the trap interrupts `wait` with rc>128; cleanup exits.
    if [ $(( $(date +%s) - started )) -gt 60 ]; then delay=5; fi
    error "rest-server exited (code ${rc}). If the tailnet interface is not up yet, address ${LISTEN_ADDRESS} cannot be bound. Retrying in ${delay}s."
    sleep "${delay}" &
    wait $! || true
    [ "${delay}" -lt 60 ] && delay=$(( delay * 2 ))
done
