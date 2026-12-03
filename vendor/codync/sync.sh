#!/bin/sh
# Copies the upstream files listed in FILES from a Codync checkout, unchanged.
# Usage: vendor/codync/sync.sh /path/to/Codync
set -eu
src=${1:?path to a Codync checkout}
here=$(cd "$(dirname "$0")" && pwd)
while IFS= read -r f; do
  [ -n "$f" ] || continue
  mkdir -p "$here/$(dirname "$f")"
  cp "$src/$f" "$here/$f"
done < "$here/FILES"
git -C "$src" rev-parse HEAD > "$here/UPSTREAM"
echo "Synced to $(cat "$here/UPSTREAM")"
