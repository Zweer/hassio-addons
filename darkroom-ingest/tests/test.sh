#!/usr/bin/env bash
# Local/CI test: builds the image and checks the HTTP contract against a temporary
# share. Needs docker and curl. Usage: darkroom-ingest/tests/test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="darkroom-ingest-test:local"
NAME="di-test-$$"
PORT="${TEST_PORT:-18090}"
WORK="$(mktemp -d)"
SHARE="${WORK}/share"
DATA="${WORK}/data"
TOKEN="test-token-0123456789abcdef"
fail=0

cleanup() {
    docker rm -f "${NAME}" "${NAME}-notoken" >/dev/null 2>&1 || true
    # Files created by the container belong to root.
    docker run --rm -v "${WORK}:/w" --entrypoint sh "${IMAGE}" -c 'rm -rf /w/*' >/dev/null 2>&1 || true
    rm -rf "${WORK}" 2>/dev/null || true
}
trap cleanup EXIT

docker build -q -t "${IMAGE}" "${HERE}/.." >/dev/null

mkdir -p "${SHARE}/social-archiver" "${DATA}"
printf '{"token":"%s","max_upload_mb":1,"max_total_gb":1,"min_free_gb":0,"log_level":"info"}' "${TOKEN}" >"${DATA}/options.json"
echo keep >"${SHARE}/social-archiver/state.json"

docker run -d --name "${NAME}" -p "127.0.0.1:${PORT}:8080" \
    -v "${SHARE}:/share" -v "${DATA}:/data:ro" "${IMAGE}" >/dev/null
B="http://127.0.0.1:${PORT}"
for _ in $(seq 1 40); do
    curl -fsS -o /dev/null "${B}/health" 2>/dev/null && break
    sleep 0.5
done

AUTH="Authorization: Bearer ${TOKEN}"
IMG="${WORK}/a.jpg"
head -c 4000 /dev/urandom >"${IMG}"
HASH="$(sha256sum "${IMG}" | cut -d' ' -f1)"

# check <description> <expected code or alternatives> <curl args...>
check() {
    local desc="$1" want="$2" got
    shift 2
    got="$(curl -s -o /dev/null -w '%{http_code}' "$@")" || true
    if [[ "${got}" =~ ^(${want})$ ]]; then
        echo "ok   ${desc} (${got})"
    else
        echo "FAIL ${desc}: wanted ${want}, got ${got}"
        fail=1
    fi
}
# has <description> <pattern> <curl args...>: response headers must match
has() {
    local desc="$1" pat="$2" hdrs
    shift 2
    hdrs="$(curl -s -D - -o /dev/null "$@" | tr -d '\r')"
    if grep -qiE "${pat}" <<<"${hdrs}"; then
        echo "ok   ${desc}"
    else
        echo "FAIL ${desc}: no header matching ${pat}"
        fail=1
    fi
}
put() { # put <path> <file> [extra curl args]
    local path="$1" file="$2"
    shift 2
    curl -s -o /dev/null -w '%{http_code}' -X PUT -H "${AUTH}" -H 'If-None-Match: *' \
        -H "X-Content-SHA256: $(sha256sum "${file}" | cut -d' ' -f1)" --data-binary "@${file}" "$@" "${B}${path}"
}

check "health" 200 "${B}/health"
check "health HEAD" 200 -I "${B}/health"

got="$(put /files/darkroom/mage/2026/a.jpg "${IMG}")"
[ "${got}" = 201 ] && echo "ok   PUT creates (201)" || { echo "FAIL PUT creates: ${got}"; fail=1; }
STORED="${SHARE}/social-archiver/darkroom/mage/2026/a.jpg"
if [ -f "${STORED}" ] && [ "$(sha256sum "${STORED}" | cut -d' ' -f1)" = "${HASH}" ]; then
    echo "ok   stored file has the same content"
else
    echo "FAIL stored file missing or different"
    fail=1
fi
[ "$(stat -c '%a' "${STORED}")" = 644 ] && echo "ok   file mode 644" || { echo "FAIL file mode $(stat -c '%a' "${STORED}")"; fail=1; }
[ "$(stat -c '%a' "$(dirname "${STORED}")")" = 755 ] && echo "ok   folder mode 755" || { echo "FAIL folder mode"; fail=1; }
[ -z "$(find "${SHARE}" -name '*.partial')" ] && echo "ok   no .partial left" || { echo "FAIL .partial left"; fail=1; }

got="$(put /files/darkroom/mage/2026/a.jpg "${IMG}")"
[ "${got}" = 412 ] && echo "ok   second PUT is 412" || { echo "FAIL second PUT: ${got}"; fail=1; }
has "412 carries the existing hash" "^x-content-sha256: ${HASH}" -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/mage/2026/a.jpg"
has "201 carries the hash" "^x-content-sha256: ${HASH}" -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/mage/2026/b.jpg"

check "wrong hash" 400 -X PUT -H "${AUTH}" -H "X-Content-SHA256: $(printf '0%.0s' {1..64})" --data-binary "@${IMG}" "${B}/files/darkroom/c.jpg"
[ ! -e "${SHARE}/social-archiver/darkroom/c.jpg" ] && echo "ok   damaged upload not stored" || { echo "FAIL damaged upload stored"; fail=1; }
check "no hash header" 400 -X PUT -H "${AUTH}" --data-binary "@${IMG}" "${B}/files/darkroom/d.jpg"
check "no token" 401 -X PUT -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/e.jpg"
check "wrong token" 401 -X PUT -H "Authorization: Bearer nope" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/e.jpg"
check "no Content-Length (chunked)" 411 -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" -H 'Transfer-Encoding: chunked' --data-binary "@${IMG}" "${B}/files/darkroom/f.jpg"
head -c 1100000 /dev/urandom >"${WORK}/big.jpg"
check "too large (limit 1 MiB)" 413 -X PUT -H "${AUTH}" -H "X-Content-SHA256: $(sha256sum "${WORK}/big.jpg" | cut -d' ' -f1)" --data-binary "@${WORK}/big.jpg" "${B}/files/darkroom/g.jpg"
check "extension not allowed" 400 -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/h.mp4"
check "outside darkroom/" 404 -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/shopify/h.jpg"
check "traversal ../" 400 --path-as-is -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/../h.jpg"
check "traversal %2e%2e" 400 --path-as-is -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/%2e%2e/h.jpg"
check "dot-file" 400 -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/.h.jpg"
check ".partial component" 400 -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/x.partial/h.jpg"
[ "$(cat "${SHARE}/social-archiver/state.json")" = keep ] && echo "ok   nothing outside darkroom/ touched" || { echo "FAIL state.json changed"; fail=1; }
[ "$(ls "${SHARE}/social-archiver")" = "$(printf 'darkroom\nstate.json')" ] && echo "ok   only darkroom/ was added" || { echo "FAIL unexpected entries in the archive"; fail=1; }

for m in DELETE GET POST PATCH HEAD; do
    check "${m} file" 405 -X "${m}" -H "${AUTH}" "${B}/files/darkroom/mage/2026/a.jpg"
done
[ -f "${STORED}" ] && echo "ok   file survives DELETE" || { echo "FAIL file deleted"; fail=1; }
check "POST health" 405 -X POST "${B}/health"
check "unknown url" 404 "${B}/other"

# Without a token (or a short one) the addon must refuse to start.
printf '{"token":"short"}' >"${DATA}/options.json"
docker run -d --name "${NAME}-notoken" -v "${SHARE}:/share" -v "${DATA}:/data:ro" "${IMAGE}" >/dev/null
sleep 3
state="$(docker inspect -f '{{.State.Running}} {{.State.ExitCode}}' "${NAME}-notoken")"
[ "${state}" = "false 1" ] && echo "ok   refuses to start with a short token" || { echo "FAIL short token: ${state}"; fail=1; }

# The archive folder is gone: health 503.
docker rm -f "${NAME}" >/dev/null
printf '{"token":"%s"}' "${TOKEN}" >"${DATA}/options.json"
mkdir -p "${WORK}/empty"
docker run -d --name "${NAME}" -p "127.0.0.1:${PORT}:8080" -v "${WORK}/empty:/share" -v "${DATA}:/data:ro" "${IMAGE}" >/dev/null
for _ in $(seq 1 40); do
    curl -s -o /dev/null "${B}/health" 2>/dev/null && break
    sleep 0.5
done
check "health without the archive" 503 "${B}/health"
check "PUT without the archive" 503 -X PUT -H "${AUTH}" -H "X-Content-SHA256: ${HASH}" --data-binary "@${IMG}" "${B}/files/darkroom/a.jpg"

if [ "${fail}" = 0 ]; then
    echo "All checks passed"
else
    echo "Some checks failed"
    docker logs "${NAME}" 2>&1 | tail -20
    exit 1
fi
