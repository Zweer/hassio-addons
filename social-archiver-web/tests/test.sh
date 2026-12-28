#!/usr/bin/env bash
# Local/CI test: builds the image and checks the HTTP contract against a temporary
# share. Needs docker and curl. Usage: social-archiver-web/tests/test.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="social-archiver-web-test:local"
NAME="sa-web-test-$$"
PORT="${TEST_PORT:-18080}"
SHARE="$(mktemp -d)"
OUTSIDE="$(mktemp -d)"
fail=0

cleanup() {
    docker rm -f "${NAME}" "${NAME}-empty" "${NAME}-rw" >/dev/null 2>&1 || true
    rm -rf "${SHARE}" "${OUTSIDE}"
}
trap cleanup EXIT

docker build -q -t "${IMAGE}" "${HERE}/.." >/dev/null

D="${SHARE}/social-archiver/shopify/zuiki.it/2026-12-25_123"
mkdir -p "${D}/thumbs" "${SHARE}/social-archiver/.social-archiver" "${SHARE}/social-archiver/instagram/u/p"
head -c 4000 /dev/urandom >"${D}/456_1.jpg"
head -c 1000 /dev/urandom >"${D}/thumbs/456_1.webp"
head -c 1000 /dev/urandom >"${SHARE}/social-archiver/instagram/u/p/001.png"
echo 'secret: x' >"${D}/post.yaml"
echo '{}' >"${SHARE}/social-archiver/state.json"
echo x >"${D}/456_2.jpg.partial"
mkdir -p "${SHARE}/social-archiver/shopify/zuiki.it/2026-12-26_789.partial/thumbs"
head -c 500 /dev/urandom >"${SHARE}/social-archiver/shopify/zuiki.it/2026-12-26_789.partial/456_1.jpg"
head -c 500 /dev/urandom >"${SHARE}/social-archiver/shopify/zuiki.it/2026-12-26_789.partial/thumbs/456_1.webp"
echo x >"${D}/456_2.jpg.fail"
echo x >"${D}/.hidden.jpg"
echo x >"${SHARE}/social-archiver/.social-archiver/lock"
echo x >"${SHARE}/social-archiver/.social-archiver/a.jpg"
echo x >"${D}/clip.mp4"
echo x >"${OUTSIDE}/leak.jpg"
ln -s "${OUTSIDE}/leak.jpg" "${D}/link.jpg"
chmod -R a+rX "${SHARE}" "${OUTSIDE}"

docker run -d --name "${NAME}" -p "127.0.0.1:${PORT}:8080" -e HEALTH_INTERVAL=1 \
    -v "${SHARE}:/share:ro" "${IMAGE}" >/dev/null
for _ in $(seq 1 30); do
    curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/health" 2>/dev/null && break
    sleep 0.5
done

B="http://127.0.0.1:${PORT}"
P="/files/shopify/zuiki.it/2026-12-25_123"

# check <description> <expected code or alternatives, e.g. "403|404"> <curl args...>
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

check "health" 200 "${B}/health"
check "health HEAD" 200 -I "${B}/health"
check "image" 200 "${B}${P}/456_1.jpg"
check "image HEAD" 200 -I "${B}${P}/456_1.jpg"
check "thumbnail" 200 "${B}${P}/thumbs/456_1.webp"
check "png" 200 "${B}/files/instagram/u/p/001.png"
check "range" 206 -H 'Range: bytes=0-99' "${B}${P}/456_1.jpg"
has "content-range" '^content-range: bytes 0-99/4000' -H 'Range: bytes=0-99' "${B}${P}/456_1.jpg"
etag="$(curl -sI "${B}${P}/456_1.jpg" | tr -d '\r' | awk -F': ' 'tolower($1)=="etag"{print $2}')"
check "etag 304" 304 -H "If-None-Match: ${etag}" "${B}${P}/456_1.jpg"
has "cache-control" '^cache-control: public, max-age=31536000, immutable' "${B}${P}/456_1.jpg"
has "nosniff" '^x-content-type-options: nosniff' "${B}${P}/456_1.jpg"
has "last-modified" '^last-modified:' "${B}${P}/456_1.jpg"
has "no version leak" '^server: nginx$' "${B}${P}/456_1.jpg"
check "missing file" 404 "${B}${P}/nope.jpg"

for f in post.yaml 456_2.jpg.partial 456_2.jpg.fail .hidden.jpg clip.mp4; do
    check "blocked ${f}" 404 "${B}${P}/${f}"
done
check "symlink out of the archive" '403|404' "${B}${P}/link.jpg"
check ".partial folder image" 404 "${B}/files/shopify/zuiki.it/2026-12-26_789.partial/456_1.jpg"
check ".partial folder thumb" 404 "${B}/files/shopify/zuiki.it/2026-12-26_789.partial/thumbs/456_1.webp"
check ".partial folder encoded dot" 404 "${B}/files/shopify/zuiki.it/2026-12-26_789%2epartial/456_1.jpg"
check "state.json" 404 "${B}/files/state.json"
check "lock" 404 "${B}/files/.social-archiver/lock"
check ".social-archiver image" 404 "${B}/files/.social-archiver/a.jpg"
check "no listing dir" 404 "${B}${P}/"
check "no listing root" 404 "${B}/files/"
check "no listing /" 404 "${B}/"
check "state.json outside /files" 404 "${B}/state.json"

check "traversal ../" "400|404" --path-as-is "${B}/files/../../etc/passwd.jpg"
check "traversal ../ deep" "400|404" --path-as-is "${B}/files/shopify/../../../etc/passwd.jpg"
check "traversal %2e%2e" "400|404" --path-as-is "${B}/files/%2e%2e/%2e%2e/etc/passwd.jpg"
check "traversal %2e%2e%2f" "400|404" --path-as-is "${B}/files/%2e%2e%2f%2e%2e%2fetc/passwd.jpg"
check "traversal double encoding" 404 --path-as-is "${B}/files/%252e%252e/%252e%252e/etc/passwd.jpg"
check "traversal backslash" 404 --path-as-is "${B}/files/..%5c..%5cetc/passwd.jpg"
check "null byte" 400 --path-as-is "${B}${P}/456_1.jpg%00.png"

for m in POST PUT DELETE PATCH; do
    check "${m} image" 405 -X "${m}" "${B}${P}/456_1.jpg"
done
check "POST health" 405 -X POST "${B}/health"

# The share is not mounted: /health must be 503.
docker run -d --name "${NAME}-empty" -p "127.0.0.1:$((PORT + 1)):8080" -e HEALTH_INTERVAL=1 "${IMAGE}" >/dev/null
sleep 2
check "health without share" 503 "http://127.0.0.1:$((PORT + 1))/health"

# The archive directory disappears while running: /health turns 503, and back to 200.
RW="$(mktemp -d)"
mkdir -p "${RW}/social-archiver"
chmod -R a+rX "${RW}"
docker run -d --name "${NAME}-rw" -p "127.0.0.1:$((PORT + 2)):8080" -e HEALTH_INTERVAL=1 \
    -v "${RW}:/share" "${IMAGE}" >/dev/null
sleep 2
check "health rw share" 200 "http://127.0.0.1:$((PORT + 2))/health"
rmdir "${RW}/social-archiver"
sleep 3
check "health with the archive gone" 503 "http://127.0.0.1:$((PORT + 2))/health"
mkdir "${RW}/social-archiver"
sleep 3
check "health with the archive back" 200 "http://127.0.0.1:$((PORT + 2))/health"
docker rm -f "${NAME}-rw" >/dev/null
rm -rf "${RW}"

if [ "${fail}" = 0 ]; then
    echo "All checks passed"
else
    echo "Some checks failed"
    docker logs "${NAME}" 2>&1 | tail -20
    exit 1
fi
