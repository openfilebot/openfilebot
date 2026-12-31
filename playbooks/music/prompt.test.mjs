// Check the actual DSH playbook projection, not descriptive Markdown below it.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { loadPlaybook } from '../../docker/mausbot/bot-focus-core.mjs'

const source = fileURLToPath(new URL('./bot.md', import.meta.url))
process.env.HAROLD_BOT_MD = source
const { botMdPath, soul, skills } = loadPlaybook('music')
assert.equal(botMdPath, source)
assert.match(soul, /local music.*workspace.*metadata.*before asking/i)
assert.match(soul, /delegated.*choose/i)
assert.match(soul, /private tracker.*prowlarr_search/i)
assert.match(soul, /only for discovery.*gazelle_music/i)
assert.match(soul, /saved playlist.*single MP3/i)
assert.doesNotMatch(soul, /release or curate|when curating playlists or exploring/i)
assert.match(soul, /explicitly authorized testnet release/i)
const chaptering = skills.find(s => s.name === 'chaptering')
assert.match(chaptering.text, /join.*selected order/i)
assert.match(chaptering.text, /exit code.*stderr/i)
assert.match(chaptering.text, /inspect.*existing output/i)
assert.match(chaptering.text, /retry only after/i)
assert.match(chaptering.text, /silent command may have\s+succeeded/i)
assert.match(chaptering.text, /local save.*stop/i)
assert.doesNotMatch(chaptering.text, /then hand the MP3/i)
console.log('PASS: loaded music persona and chaptering boundaries')
