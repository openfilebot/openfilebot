#!/bin/sh
# Single source of truth for CI and both image builds. Run in a fresh workspace.
set -eu
dest=${1:?workspace directory required}
flavor=${2:?native or mausbot required}
case "$flavor" in native|mausbot) ;; *) exit 2 ;; esac
case "${WITH_RHYTHM:-0}" in 0|1) ;; *) exit 2 ;; esac
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT

checkout() {
    git init -q "$scratch/$1"
    git -C "$scratch/$1" fetch -q --depth 1 "$2" "$3"
    git -C "$scratch/$1" checkout -q --detach FETCH_HEAD
    test "$(git -C "$scratch/$1" rev-parse HEAD)" = "$3"
    rm -rf "$scratch/$1/.git"
}

checkout dsh-arr "${DSH_ARR_REPO:-https://github.com/openfilebot/dsh-arr.git}" \
    "${DSH_ARR_REF:-dece3f432c7993776a56667d7f1630524be59552}"
checkout dsh-tool-download "${DSH_DOWNLOAD_REPO:-https://github.com/openfilebot/dsh-tool-download.git}" \
    "${DSH_DOWNLOAD_REF:-c5f8cb3e96da57e200af0992ffcebb82c16b81d7}"
if [ "${WITH_RHYTHM:-0}" = 1 ]; then
    checkout dsh-rhythm "${DSH_RHYTHM_REPO:-https://github.com/openfilebot/dsh-rhythm.git}" \
        "${DSH_RHYTHM_REF:-39efc12be88dff6ac25b0d35a2031523c31c4983}"
fi

mkdir -p "$dest"
for pkg in dsh-tool-prowlarr dsh-tool-gazelle dsh-tool-simkl dsh-tool-tag dsh-tool-download dsh-rhythm; do
    case "$pkg" in
        dsh-tool-simkl|dsh-tool-tag) [ "$flavor" = mausbot ] || continue ;;
        dsh-rhythm) [ "${WITH_RHYTHM:-0}" = 1 ] || continue ;;
    esac
    case "$pkg" in
        dsh-tool-download|dsh-rhythm) src="$scratch/$pkg" ;;
        *) src="$scratch/dsh-arr/$pkg" ;;
    esac
    test ! -e "$dest/$pkg" || { echo "Refusing to replace $dest/$pkg" >&2; exit 1; }
    mv "$src" "$dest/$pkg"
    if [ -f "$dest/pnpm-workspace.yaml" ]; then
        sed -i "/^  - dsh-goal-autonomy$/a\\  - $pkg" "$dest/pnpm-workspace.yaml"
        grep -qx "  - $pkg" "$dest/pnpm-workspace.yaml"
    fi
done

# Use the same Prowlarr link table as the discovery plugin. Do not change the
# standalone package's manifest or frozen lock when CI checks it independently.
if [ -f "$dest/pnpm-workspace.yaml" ]; then
    node --input-type=module - "$dest/dsh-tool-download/package.json" <<'JS'
import fs from 'node:fs'
const file = process.argv[2]
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
pkg.dependencies['dsh-tool-prowlarr'] = 'workspace:*'
fs.writeFileSync(file, JSON.stringify(pkg, null, 2))
JS
fi
