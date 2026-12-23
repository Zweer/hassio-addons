#!/usr/bin/env bash
# Tests for shared/log.sh, run by the Lint job under bash and under POSIX sh.
#   shared/test_log.sh            bash
#   SHELL_UNDER_TEST=sh shared/test_log.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SH="${SHELL_UNDER_TEST:-bash}"
failures=0

# run <env...> -- <commands>: source log.sh in a fresh shell, print stdout then "|" then stderr
run() {
    local envs=()
    while [ "$1" != "--" ]; do envs+=("$1"); shift; done
    shift
    local out err
    err="$(mktemp)"
    out="$(env -i PATH="${PATH}" TZ=Europe/Rome "${envs[@]+"${envs[@]}"}" "${SH}" -c ". '${HERE}/log.sh'; $*" 2>"${err}")" || true
    printf '%s|%s' "${out}" "$(cat "${err}")"
    rm -f "${err}"
}

expect_match() {
    local name="$1" actual="$2" pattern="$3"
    if printf "%s" "${actual}" | tr "\n" " " | grep -Eq -- "${pattern}"; then
        echo "ok   ${name}"
    else
        echo "FAIL ${name}: '${actual}' does not match /${pattern}/"
        failures=$((failures + 1))
    fi
}

TS='[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} CES?T'

expect_match "layout: time TZ LEVEL [tag] message" \
    "$(run NO_COLOR=1 LOG_TAG=git-sync -- 'log_info "PULL: fetching"')" \
    "^${TS} INFO  \[git-sync\] PULL: fetching\|$"

expect_match "log is log_info" \
    "$(run NO_COLOR=1 LOG_TAG=x -- 'log hello world')" \
    "^${TS} INFO  \[x\] hello world\|$"

expect_match "errors go to stderr" \
    "$(run NO_COLOR=1 LOG_TAG=x -- 'log_error boom')" \
    "^\|${TS} ERROR \[x\] boom ?$"

expect_match "levels are padded to five" \
    "$(run NO_COLOR=1 LOG_TAG=x LOG_LEVEL=debug -- 'log_debug a; log_warn b; log_ok c')" \
    "DEBUG \[x\] a.*WARN  \[x\] b.*OK    \[x\] c"

expect_match "step banner" \
    "$(run NO_COLOR=1 LOG_TAG=x -- 'log_step PUSH')" \
    "INFO  \[x\] ── PUSH ──"

expect_match "debug hidden at info" \
    "$(run NO_COLOR=1 LOG_TAG=x -- 'log_debug hidden; log_info shown')" \
    "^${TS} INFO  \[x\] shown\|$"

expect_match "warning threshold (HA spelling) hides info" \
    "$(run NO_COLOR=1 LOG_TAG=x LOG_LEVEL=warning -- 'log_info no; log_warn yes')" \
    "^${TS} WARN  \[x\] yes\|$"

expect_match "error threshold keeps only errors" \
    "$(run NO_COLOR=1 LOG_TAG=x LOG_LEVEL=ERROR -- 'log_warn no; log_error yes')" \
    "^\|${TS} ERROR \[x\] yes$"

expect_match "colours by default" \
    "$(run LOG_TAG=x -- 'log_info c')" \
    $'\033\\[32mINFO \033\\[0m \\[x\\] c'

expect_match "log_die exits 1 after logging" \
    "$(run NO_COLOR=1 LOG_TAG=x -- 'log_die bye; echo not-reached')" \
    "^\|${TS} ERROR \[x\] bye$"

expect_match "default tag" \
    "$(run NO_COLOR=1 -- 'log_info x')" \
    "\[addon\] x"

if [ "${failures}" -gt 0 ]; then
    echo "${failures} test(s) failed (${SH})"
    exit 1
fi
echo "all log.sh tests passed (${SH})"
