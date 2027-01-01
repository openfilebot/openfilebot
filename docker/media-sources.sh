#!/bin/sh
# Single source of truth for CI and both image builds. Run in a fresh workspace.
set -eu
dest=${1:?workspace directory required}
flavor=${2:?native or mausbot required}
case "$flavor" in native|mausbot) ;; *) exit 2 ;; esac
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
    "${DSH_ARR_REF:-e335961118cd82b2e132ccbf491a0d02fe7570e8}"
checkout dsh-tool-download "${DSH_DOWNLOAD_REPO:-https://github.com/openfilebot/dsh-tool-download.git}" \
    "${DSH_DOWNLOAD_REF:-dd5bec2c72b5b3e461f765448046fcf78352843d}"
checkout dsh-rhythm "${DSH_RHYTHM_REPO:-https://github.com/openfilebot/dsh-rhythm.git}" \
    "${DSH_RHYTHM_REF:-b7695bc3831fe3b59b51a823f9de5f0228e5c736}"

mkdir -p "$dest"
for pkg in dsh-tool-prowlarr dsh-tool-gazelle dsh-tool-simkl dsh-tool-tag dsh-tool-download dsh-rhythm; do
    case "$pkg" in
        dsh-tool-simkl|dsh-tool-tag) [ "$flavor" = mausbot ] || continue ;;
    esac
    case "$pkg" in
        dsh-tool-download|dsh-rhythm) src="$scratch/$pkg" ;;
        *) src="$scratch/dsh-arr/$pkg" ;;
    esac
    test ! -e "$dest/$pkg" || { echo "Refusing to replace $dest/$pkg" >&2; exit 1; }
    mv "$src" "$dest/$pkg"
    if [ -f "$dest/pnpm-workspace.yaml" ]; then
        # The pinned sibling sources still target alpha.1. Compile the staged
        # copies against the image SDK, including their runtime peer contracts.
        node --input-type=module - "$dest/$pkg/package.json" <<'JS'
import fs from 'node:fs'
const file = process.argv[2]
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
for (const deps of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
  for (const [name, version] of Object.entries(deps ?? {})) {
    if (name.startsWith('@deepseek-ai/dsh-') && version === '0.4.1-alpha.1')
      deps[name] = '0.4.1-alpha.2'
    if (name === '@deepseek-ai/cordis' && /^~?4\.3\.1-alpha\.1$/.test(version))
      deps[name] = version.replace('alpha.1', 'alpha.3')
    if (name === '@deepseek-ai/schemastery' && version === '3.21.1-alpha.1')
      deps[name] = '3.21.1-alpha.3'
  }
}
if (pkg.name === 'dsh-tool-download') pkg.dependencies['dsh-tool-prowlarr'] = 'workspace:*'
fs.writeFileSync(file, JSON.stringify(pkg, null, 2))
JS
        sed -i "/^  - dsh-goal-autonomy$/a\\  - $pkg" "$dest/pnpm-workspace.yaml"
        grep -qx "  - $pkg" "$dest/pnpm-workspace.yaml"
    fi
done
