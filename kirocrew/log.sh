# shellcheck shell=bash
# ==============================================================================
# Shared logging for the addon scripts (run.sh and friends).
#
# CANONICAL COPY: shared/log.sh at the repository root. Every addon that uses it
# has an identical copy as <addon>/log.sh (the Docker build context is the addon
# folder, so the file must live there). Edit shared/log.sh and run
# scripts/sync-shared.sh; the Lint job fails when a copy drifts.
#
# Every line has the same layout as the Node addons (social-archiver src/log.ts):
#
#   2026-12-23 14:02:11 CET INFO  [git-sync] PULL: fetching origin/main
#
# Local time (TZ), a fixed-width level, the tag, the message. Levels are coloured
# with ANSI codes, which the Home Assistant log panel renders; NO_COLOR turns
# them off. Errors go to stderr.
#
# Usage:
#   LOG_TAG="git-sync"          # the addon (or part) that logs
#   LOG_LEVEL="info"            # debug | info | warning (warn) | error; default info
#   . /log.sh
#   log_info "starting"         # also: log (same as log_info)
#   log_debug "details"         # only with LOG_LEVEL=debug
#   log_warn "non-fatal issue"
#   log_error "fatal issue"     # stderr
#   log_step "PULL"             # phase banner: "── PULL ──"
#   log_ok "pushed 3 files"     # success milestone, level OK
#   log_die "cannot continue"   # log_error, then exit 1
#
# Works in bash and in POSIX sh (ash, dash).
# ==============================================================================

LOG_TAG="${LOG_TAG:-addon}"
LOG_LEVEL="${LOG_LEVEL:-info}"

# Level threshold as a number: debug 0, info 1, warn 2, error 3.
_log_rank() {
    case "$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')" in
        debug) echo 0 ;;
        warn | warning) echo 2 ;;
        error) echo 3 ;;
        *) echo 1 ;;
    esac
}

# _log_write <rank> <LEVEL> <ansi colour> <message...>
_log_write() {
    _log_r="$1" _log_name="$2" _log_color="$3"
    shift 3
    [ "${_log_r}" -ge "$(_log_rank "${LOG_LEVEL}")" ] || return 0
    _log_label="$(printf '%-5s' "${_log_name}")"
    if [ -z "${NO_COLOR:-}" ]; then
        _log_label="$(printf '\033[%sm%s\033[0m' "${_log_color}" "${_log_label}")"
    fi
    _log_line="$(printf '%s %s [%s] %s' "$(date '+%Y-%m-%d %H:%M:%S %Z')" "${_log_label}" "${LOG_TAG}" "$*")"
    if [ "${_log_name}" = "ERROR" ]; then
        printf '%s\n' "${_log_line}" >&2
    else
        printf '%s\n' "${_log_line}"
    fi
}

log_debug() { _log_write 0 DEBUG 90 "$@"; }
log_info() { _log_write 1 INFO 32 "$@"; }
log() { log_info "$@"; }
log_warn() { _log_write 2 WARN 33 "$@"; }
log_error() { _log_write 3 ERROR '1;31' "$@"; }
log_step() { _log_write 1 INFO 32 "── $* ──"; }
log_ok() { _log_write 1 OK '1;32' "$@"; }
log_die() {
    log_error "$@"
    exit 1
}
