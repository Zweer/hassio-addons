#!/usr/bin/env bash
# shellcheck shell=bash
# ==============================================================================
# Restic Server - append-only restic REST server + scheduled local prune
#
#   1. Read the HA addon options from /data/options.json.
#   2. Refuse to start without valid users (unique names, REST password each).
#      rest-server listens on 0.0.0.0:8000 in the container; HA maps the host port.
#   3. Build the htpasswd file (bcrypt) with every user.
#   4. Start the scheduler (daily forget+prune, weekly check) in the background.
#   5. If the Supervisor offers an MQTT broker, publish the backup status of every
#      user to Home Assistant (status.sh); otherwise run exactly as before.
#   6. Run rest-server in the foreground (--append-only --private-repos); the
#      HA watchdog (tcp) restarts the addon if the port stops answering.
#
# SECRETS: never `set -x`, never put a password on a command line. The REST
# passwords reach htpasswd on stdin; each repository password reaches restic via
# a root-only per-user RESTIC_PASSWORD_FILE.
# ==============================================================================
set -euo pipefail
set +x

OPTIONS_FILE="${OPTIONS_FILE:-/data/options.json}"
DATA_DIR="${DATA_DIR:-/share/restic}"
HTPASSWD_FILE="${HTPASSWD_FILE:-/data/htpasswd}"
REPO_PW_DIR="${REPO_PW_DIR:-/run/restic-repo-passwords}"
SCHEDULER_POLL="${SCHEDULER_POLL:-30}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# --- Logging ------------------------------------------------------------------
# Shared format (see shared/log.sh in the repository):
#   "2026-12-23 04:30:00 CET INFO  [restic-server] Prune: done"
LOG_TAG="restic-server"
# shellcheck source=log.sh
. "${SCRIPT_DIR}/log.sh"

opt() { jq -r --arg k "$1" --arg d "${2:-}" 'if .[$k] == null then $d else .[$k] end | tostring' "${OPTIONS_FILE}"; }

# --- Options ------------------------------------------------------------------
LISTEN="0.0.0.0:8000"
PRUNE_ENABLED="$(opt prune_enabled true)"
PRUNE_TIME="$(opt prune_time 04:30)"
TIMEZONE="$(opt timezone Europe/Rome)"
STATUS_INTERVAL="$(opt status_interval_minutes 60)"
STALE_HOURS="$(opt stale_hours 26)"

# --- Validation ---------------------------------------------------------------
if ! [[ "${PRUNE_TIME}" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]]; then
    log_die "Invalid 'prune_time' '${PRUNE_TIME}': expected HH:MM (24h)."
fi
if [ ! -e "/usr/share/zoneinfo/${TIMEZONE}" ]; then
    log_die "Unknown 'timezone' '${TIMEZONE}'."
fi
if ! [[ "${STATUS_INTERVAL}" =~ ^[0-9]+$ ]] || [ "${STATUS_INTERVAL}" -lt 1 ] || [ "${STATUS_INTERVAL}" -gt 1440 ]; then
    log_die "Invalid 'status_interval_minutes' '${STATUS_INTERVAL}': expected a number of minutes between 1 and 1440."
fi
if ! [[ "${STALE_HOURS}" =~ ^[0-9]+$ ]] || [ "${STALE_HOURS}" -lt 1 ] || [ "${STALE_HOURS}" -gt 8760 ]; then
    log_die "Invalid 'stale_hours' '${STALE_HOURS}': expected a number of hours between 1 and 8760."
fi

# users: list of { username, password, repository_password }. Validate every
# entry before touching anything; never print a password.
if [ "$(jq -r '(.users // []) | type' "${OPTIONS_FILE}")" != "array" ]; then
    log_die "The 'users' option must be a list."
fi
USER_COUNT="$(jq -r '(.users // []) | length' "${OPTIONS_FILE}")"
if [ "${USER_COUNT}" -lt 1 ]; then
    log_die "No users configured. Add at least one entry to the 'users' option (username, password, repository_password) in the addon configuration, then start the addon again."
fi

user_field() { jq -r --argjson i "$1" --arg k "$2" '.users[$i][$k] // "" | tostring' "${OPTIONS_FILE}"; }

USERNAMES=()
PASSWORDS=()
declare -A SEEN=()
for ((i = 0; i < USER_COUNT; i++)); do
    u="$(user_field "${i}" username)"
    n=$((i + 1))
    if ! [[ "${u}" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ ]]; then
        log_die "User #${n}: invalid 'username': use letters, digits, '.', '_' or '-', starting with a letter or digit (max 64 chars)."
    fi
    if [ -n "${SEEN[${u}]:-}" ]; then
        log_die "User #${n}: duplicate username '${u}'. Usernames must be unique."
    fi
    SEEN["${u}"]=1
    pw="$(user_field "${i}" password)"
    if [ -z "${pw}" ]; then
        log_die "User '${u}': the 'password' option is empty. Set a REST password for this user in the addon configuration, then start the addon again."
    fi
    if [ "$(printf '%s' "${pw}" | wc -c)" -gt 72 ]; then
        log_die "User '${u}': the 'password' option is longer than 72 bytes (bcrypt limit)."
    fi
    USERNAMES+=("${u}")
    PASSWORDS+=("${pw}")
done
unset pw

mkdir -p "${DATA_DIR}"
umask 077

# --- htpasswd (bcrypt, password on stdin only) --------------------------------
rm -f "${HTPASSWD_FILE}"
for ((i = 0; i < USER_COUNT; i++)); do
    u="${USERNAMES[i]}"
    flags="-iB"
    # -c creates (truncates) the file: only for the first user.
    if [ "${i}" -eq 0 ]; then flags="-iBc"; fi
    printf '%s' "${PASSWORDS[i]}" | htpasswd "${flags}" "${HTPASSWD_FILE}" "${u}" >/dev/null 2>&1 \
        || log_die "Could not generate the htpasswd entry for user '${u}'."
done
unset PASSWORDS
log_info "Auth: htpasswd generated for ${USER_COUNT} user(s): ${USERNAMES[*]}."

# --- Repository password files (root-only, one per user) ----------------------
# Used by the scheduled prune/check and by the status publisher (READ_USERS).
READ_USERS=()
PRUNE_USERS=()
rm -rf "${REPO_PW_DIR}"
mkdir -p "${REPO_PW_DIR}"
chmod 700 "${REPO_PW_DIR}"
if [ "${PRUNE_ENABLED}" != "true" ]; then
    log_info "Scheduled prune is disabled (prune_enabled: false)."
fi
for ((i = 0; i < USER_COUNT; i++)); do
    u="${USERNAMES[i]}"
    rpw="$(user_field "${i}" repository_password)"
    if [ -z "${rpw}" ]; then
        if [ "${PRUNE_ENABLED}" = "true" ]; then
            log_warn "User '${u}': scheduled prune DISABLED, 'repository_password' is empty. Set it to the restic repository password to enable forget/prune/check for this user."
        fi
        continue
    fi
    printf '%s' "${rpw}" > "${REPO_PW_DIR}/${u}"
    chmod 600 "${REPO_PW_DIR}/${u}"
    READ_USERS+=("${u}")
    if [ "${PRUNE_ENABLED}" = "true" ]; then
        PRUNE_USERS+=("${u}")
    fi
done
unset rpw

# shellcheck source=status.sh
. "${SCRIPT_DIR}/status.sh"

# --- Scheduled maintenance ----------------------------------------------------
# Runs restic directly on each repository directory (not via rest-server), so
# the append-only restriction on the HTTP side does not apply.
run_restic() {
    # $1 = user, $2 = label, rest = restic args
    local user="$1" label="$2"; shift 2
    log_info "[${user}] ${label}: starting"
    # pipefail makes the pipeline fail when restic fails.
    if RESTIC_PASSWORD_FILE="${REPO_PW_DIR}/${user}" restic --no-cache -r "${DATA_DIR}/${user}" "$@" 2>&1 | sed 's/^/    /'; then
        log_info "[${user}] ${label}: OK"; return 0
    fi
    log_error "[${user}] ${label}: FAILED (see output above)"
    return 1
}

maintenance() {
    local dow="$1" user rc
    for user in "${PRUNE_USERS[@]}"; do
        if [ ! -f "${DATA_DIR}/${user}/config" ]; then
            log_warn "[${user}] Maintenance skipped: no restic repository at '${DATA_DIR}/${user}' yet (run 'restic init' from the client first)."
            continue
        fi
        rc=0
        run_restic "${user}" "forget+prune" forget --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune || rc=$?
        record_result "${user}" prune "${rc}"
        if [ "${dow}" = "7" ]; then
            rc=0
            run_restic "${user}" "check" check || rc=$?
            record_result "${user}" check "${rc}"
        fi
    done
    # Refresh the Home Assistant entities with the new sizes and job results.
    status_publish || true
}

scheduler() {
    local last_day="" now day dow
    log_info "Scheduler: prune daily at ${PRUNE_TIME} ${TIMEZONE}, check every Sunday after the prune, for: ${PRUNE_USERS[*]}."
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
STATUS_PID=""
# Stops the status loop (and its MQTT connection), then marks the devices offline.
stop_status() {
    if [ -n "${STATUS_PID}" ]; then
        pkill -P "${STATUS_PID}" 2>/dev/null || true
        kill "${STATUS_PID}" 2>/dev/null || true
        STATUS_PID=""
        status_offline
    fi
}
unset RESTIC_PASSWORD
status_init
if [ "${STATUS_ENABLED}" = "true" ]; then
    status_loop &
    STATUS_PID=$!
fi
if [ "${#PRUNE_USERS[@]}" -gt 0 ]; then
    scheduler &
    SCHED_PID=$!
elif [ "${PRUNE_ENABLED}" = "true" ]; then
    log_warn "Scheduled prune is not running: no user has a 'repository_password'."
fi

# --- rest-server --------------------------------------------------------------
RS_PID=""
cleanup() {
    log_info "Stopping..."
    [ -n "${RS_PID}" ] && kill "${RS_PID}" 2>/dev/null || true
    if [ -n "${SCHED_PID}" ]; then
        pkill -P "${SCHED_PID}" 2>/dev/null || true
        kill "${SCHED_PID}" 2>/dev/null || true
    fi
    stop_status
    exit 0
}
trap cleanup TERM INT

log_info "Data: ${DATA_DIR} (one repository per user: ${DATA_DIR}/<username>)"
log_info "Mode: append-only, private repositories."
log_info "Listening on http://${LISTEN}/<username>/ (container port; host port is set in the addon Network section)."

rest-server \
    --path "${DATA_DIR}" \
    --htpasswd-file "${HTPASSWD_FILE}" \
    --listen "${LISTEN}" \
    --append-only \
    --private-repos &
RS_PID=$!
rc=0
wait "${RS_PID}" || rc=$?
RS_PID=""
log_error "rest-server exited (code ${rc}); stopping so Home Assistant can restart the addon."
if [ -n "${SCHED_PID}" ]; then
    pkill -P "${SCHED_PID}" 2>/dev/null || true
    kill "${SCHED_PID}" 2>/dev/null || true
fi
stop_status
exit "${rc}"
