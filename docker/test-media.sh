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
sh docker/media-sources.sh "$root" mausbot
node --input-type=module - "$root" <<'JS'
import assert from 'node:assert/strict'
import fs from 'node:fs'
const root = process.argv[2]
for (const image of ['docker/Dockerfile', 'docker/Dockerfile.mausbot']) {
  const runtime = fs.readFileSync(image, 'utf8').match(/@deepseek-ai\/dsh@([^\s]+)/)?.[1]
  assert.ok(runtime, image)
  for (const dir of fs.readdirSync(root).filter(d => d.startsWith('dsh-'))) {
    const pkg = JSON.parse(fs.readFileSync(root + '/' + dir + '/package.json', 'utf8'))
    assert.equal(pkg.peerDependencies['@deepseek-ai/dsh-tools'], runtime, image + ': ' + dir)
    for (const deps of [pkg.devDependencies, pkg.peerDependencies, pkg.dependencies]) {
      for (const [name, pin] of Object.entries(deps ?? {}))
        if (name.startsWith('@deepseek-ai/dsh-')) assert.equal(pin, runtime, dir + ': ' + name)
    }
  }
}
JS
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
