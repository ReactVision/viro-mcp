#!/usr/bin/env bash
#
# Copy the templates and samples (viro's examples/scenes) and the UI kit they import (viro's
# components/UI folder) into vendor/examples (the kit in vendor/examples/kit), with viro's LICENSE,
# which list_examples, get_example and validate_scene read. viro is the source; run this after a
# change there. Reads the viro checkout beside this repo (VIRO_DIR to name another).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
viro="${VIRO_DIR:-$here/../viro}"
[ -f "$viro/examples/scenes/STYLE.md" ] && [ -f "$viro/components/UI/index.ts" ] || { echo "No viro checkout with examples/scenes/STYLE.md and components/UI at $viro. Set VIRO_DIR to it." >&2; exit 1; }
# The copy is named after viro's HEAD, so it must be that commit's files.
dirty="$(git -C "$viro" status --porcelain -- examples/scenes components/UI LICENSE)"
[ -z "$dirty" ] || { printf 'viro has uncommitted changes in what is copied; commit or stash them first:\n%s\n' "$dirty" >&2; exit 1; }

mkdir -p "$here/vendor"
out="$here/vendor/examples"
# Built beside the old copy and swapped in only once every copy succeeded.
tmp="$(mktemp -d "$here/vendor/.examples.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
chmod 755 "$tmp"
cp "$viro"/examples/scenes/*.tsx "$viro/examples/scenes/STYLE.md" "$viro/LICENSE" "$tmp/"
cp -R "$viro/components/UI" "$tmp/kit"
rm -rf "$out"
mv "$tmp" "$out"
echo "vendored $(ls "$out"/*.tsx | wc -l | tr -d ' ') scenes and the UI kit from $viro (viro $(git -C "$viro" rev-parse --short HEAD))"
