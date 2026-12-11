#!/bin/sh
# =============================================================================
# suwayomi_query.sh - query the Suwayomi GraphQL API under auth_mode: simple_login
# =============================================================================
# simple_login accepts neither HTTP Basic credentials nor a static token: the
# server only trusts a session cookie obtained through its login form (a CSRF
# token from GET /login.html, then a form POST). Home Assistant's REST platform
# cannot do that, so this script logs in with curl on every run and prints the
# raw GraphQL JSON response on stdout. It is called by the `command_line`
# sensors in ha-sensors.yaml.
#
# Usage: suwayomi_query.sh <base_url> <username> <password> <fast|slow>
#   fast = download queue + library update status (poll every 30s)
#   slow = library counts, last update, server version (poll every 5 min)
#
# Install: copy to /config/scripts/suwayomi_query.sh (needs only sh + curl,
# both present in the Home Assistant Core container).
# Exit code is non-zero (and nothing is printed) when the login or the query
# fails, so the sensors turn unavailable.
# =============================================================================
set -eu

if [ "$#" -ne 4 ]; then
    echo "usage: $0 <base_url> <username> <password> <fast|slow>" >&2
    exit 2
fi
base="${1%/}"
user="$2"
pass="$3"
mode="$4"

case "$mode" in
    fast)
        query='{ downloadStatus { state queue { progress chapter { name } manga { title } } } libraryUpdateStatus { jobsInfo { isRunning totalJobs finishedJobs } } }'
        ;;
    slow)
        query='{ library: mangas(condition:{inLibrary:true}){ totalCount } unread: chapters(condition:{isRead:false,isDownloaded:false}){ totalCount } downloaded: chapters(condition:{isDownloaded:true}){ totalCount } categories { totalCount } sources { totalCount } lastUpdateTimestamp { timestamp } aboutServer { name version revision buildType buildTime } }'
        ;;
    *)
        echo "unknown mode: $mode" >&2
        exit 2
        ;;
esac

jar="$(mktemp)"
trap 'rm -f "$jar"' EXIT

# 1. Open a session and read the CSRF token from the login form.
csrf="$(curl -fsS --max-time 15 -c "$jar" -b "$jar" "$base/login.html" \
    | sed -n 's/.*name="csrf-token" value="\([^"]*\)".*/\1/p' | head -n 1)"
[ -n "$csrf" ] || { echo "no CSRF token in login page" >&2; exit 1; }

# 2. Log in. Success is a 303 redirect; a wrong password re-renders the form
#    with HTTP 200.
code="$(curl -sS --max-time 15 -o /dev/null -w '%{http_code}' -c "$jar" -b "$jar" \
    --data-urlencode "user=$user" --data-urlencode "pass=$pass" \
    --data-urlencode "csrf-token=$csrf" "$base/login.html")"
[ "$code" = "303" ] || { echo "login failed (HTTP $code)" >&2; exit 1; }

# 3. Run the query with the session cookie. GraphQL reports auth errors with
#    HTTP 200, so fail when the response carries no data.
payload="$(printf '{"query":"%s"}' "$(printf '%s' "$query" | sed 's/"/\\"/g')")"
out="$(curl -fsS --max-time 20 -b "$jar" -H 'Content-Type: application/json' \
    -d "$payload" "$base/api/graphql")"
case "$out" in
    *'"data":{'*) printf '%s\n' "$out" ;;
    *) echo "query failed: $out" >&2; exit 1 ;;
esac
