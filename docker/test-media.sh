#!/bin/sh
# Exercise the same pnpm workspace layout and plugin identities as the images.
set -eu
cd "$(dirname "$0")/.."
if [ -n "${OPENFILEBOT_MEDIA_DIR:-}" ]; then
    root=$OPENFILEBOT_MEDIA_DIR
    mkdir "$root"
else
    root=$(mktemp -d)
    trap 'rm -rf "$root"' EXIT
fi
cp package.json pnpm-workspace.yaml tsconfig.base.json .npmrc "$root/"
WITH_RHYTHM=1 sh docker/media-sources.sh "$root" mausbot
cd "$root"
pnpm install --no-frozen-lockfile --ignore-scripts
pnpm -r --workspace-concurrency=1 build
node --input-type=module <<'JS'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const fromDownloader = createRequire(pathToFileURL(process.cwd() + '/dsh-tool-download/lib/index.js'))
const peer = await import(pathToFileURL(fromDownloader.resolve('dsh-tool-prowlarr/links')))
const discovery = await import('./dsh-tool-prowlarr/lib/links.js')
const ref = discovery.storeReleaseLinks({ downloadUrl: 'https://example.invalid/fixture' })
assert.equal(peer.takeReleaseLinks(ref)?.downloadUrl, 'https://example.invalid/fixture')
JS
(cd dsh-rhythm && pnpm typecheck && pnpm test)
python3 dsh-rhythm/tests/fixtures.py "$root/fixture"
export RHYTHM_CATALOG="$root/fixture/catalog.json"
export RHYTHM_ENTRY="$root/dsh-rhythm/lib/index.js"
cd dsh-tool-download
pnpm typecheck
pnpm test
