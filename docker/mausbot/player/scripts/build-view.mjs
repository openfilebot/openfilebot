#!/usr/bin/env node
/**
 * Generate `view/haven-stream.iife.js`: the haven-aol/stream browser
 * bundle the player view inlines. This is the ONLY way that file is
 * produced — never edit it by hand. The card has no build step at
 * runtime and no FEE/FBL implementation of its own; it ships the
 * shared module, bundled with the workspace's tsdown.
 *
 * Run from this directory with the sibling haven-aol checkout in
 * place:  node scripts/build-view.mjs
 */
import { execFileSync } from 'node:child_process'
import { renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const playerDir = join(here, '..')
const tsdown = join(playerDir, '..', '..', '..', 'node_modules', '.bin', 'tsdown')

execFileSync(tsdown, ['-c', join(here, 'tsdown.view.config.mjs')], { cwd: playerDir, stdio: 'inherit' })
renameSync(join(playerDir, 'view', 'stream-entry.iife.js'), join(playerDir, 'view', 'haven-stream.iife.js'))
console.log('wrote view/haven-stream.iife.js')
