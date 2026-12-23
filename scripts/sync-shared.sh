#!/usr/bin/env bash
# ==============================================================================
# Copy the canonical shared files into the addons that use them.
#
# The Docker build context of each addon is its own folder, so a shared file
# cannot be COPY'd from the repository root: every addon keeps an identical
# copy. An addon opts in by having the file (e.g. <addon>/log.sh); this script
# refreshes those copies, or adds one with --add.
#
#   scripts/sync-shared.sh                 refresh every existing copy
#   scripts/sync-shared.sh --add <addon>   also start using the files in <addon>
#   scripts/sync-shared.sh --check         exit 1 if a copy differs (CI)
# ==============================================================================
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SHARED_DIR="${ROOT}/shared"
SHARED_FILES=(log.sh)

mode="sync"
add=()
while [ $# -gt 0 ]; do
    case "$1" in
        --check) mode="check" ;;
        --add)
            shift
            [ $# -gt 0 ] || { echo "--add needs an addon folder" >&2; exit 2; }
            [ -f "${ROOT}/$1/config.yaml" ] || { echo "$1 is not an addon folder" >&2; exit 2; }
            add+=("$1")
            ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
    shift
done

status=0
for file in "${SHARED_FILES[@]}"; do
    canonical="${SHARED_DIR}/${file}"
    for config in "${ROOT}"/*/config.yaml; do
        addon="$(basename "$(dirname "${config}")")"
        copy="${ROOT}/${addon}/${file}"
        wanted=0
        [ -f "${copy}" ] && wanted=1
        for a in "${add[@]+"${add[@]}"}"; do [ "${a}" = "${addon}" ] && wanted=1; done
        [ "${wanted}" -eq 1 ] || continue

        if [ "${mode}" = "check" ]; then
            if cmp -s "${canonical}" "${copy}"; then
                echo "ok      ${addon}/${file}"
            else
                echo "DRIFT   ${addon}/${file} differs from shared/${file}: run scripts/sync-shared.sh" >&2
                status=1
            fi
        elif ! cmp -s "${canonical}" "${copy}" 2>/dev/null; then
            cp "${canonical}" "${copy}"
            echo "updated ${addon}/${file}"
        else
            echo "ok      ${addon}/${file}"
        fi
    done
done
exit "${status}"
