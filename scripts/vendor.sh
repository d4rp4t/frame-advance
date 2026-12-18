#!/usr/bin/env bash
# Usage: scripts/vendor.sh <path-to-emulator-repo> [ref]
# Copies pkg/arkade (non-test sources) at ref into ./arkade, keeping frameadvance_*.go.
set -euo pipefail
repo=${1:?path to arkade-os/emulator checkout}
ref=${2:-origin/master}
root=$(cd "$(dirname "$0")/.." && pwd)
sha=$(git -C "$repo" rev-parse "$ref")
find "$root/arkade" -maxdepth 1 -name '*.go' ! -name 'frameadvance_*.go' -delete
git -C "$repo" ls-tree --name-only "$sha" pkg/arkade/ | grep '\.go$' | grep -v '_test\.go$' |
while read -r f; do
  git -C "$repo" show "$sha:$f" > "$root/arkade/$(basename "$f")"
done
git -C "$repo" show "$sha:pkg/arkade/go.mod" > "$root/arkade/UPSTREAM.go.mod"
printf 'github.com/arkade-os/emulator pkg/arkade\n%s\n' "$sha" > "$root/arkade/UPSTREAM"
echo "vendored pkg/arkade @ $sha"
