#!/usr/bin/env node
/**
 * domains.mjs — Canonical registry of Haven specialist domains embedded in OpenMausBot.
 *
 * Pure declarative metadata shared across:
 *   - `keys.mjs` (deterministic BIP-44 HD wallet index assignment)
 *   - `haven-fund.mjs` (Treasury Inbox -> domain wallet funding & disperse)
 *   - `entrypoint.sh` (per-domain DSH_HOME, profile instantiation, staggered patrols)
 *   - `seed-openmausbot-core.mjs` (OpenMausBot `instances["dsh-<domain>"]` registration)
 *   - `bot-focus-core.mjs` (OpenMausBot bot creation, skill installation, engine binding)
 */

export const FLEET_DOMAINS = Object.freeze([
  Object.freeze({
    id: 'music',
    hdIndex: 1,
    botName: 'Harold',
    agentName: 'Harold',
    instanceId: 'dsh-music',
    profileName: 'acp-music',
    displayName: 'Haven Music Harness (dsh)',
    arkivGroup: 'haven.audio.full',
    patrolCron: '05 */6 * * *',
    extraPlugins: ['dsh-tool-gazelle'],
    playbookDirName: 'music',
    legacyPlaybookDirName: 'harold',
  }),
  Object.freeze({
    id: 'movies',
    hdIndex: 2,
    botName: 'Criterion',
    agentName: 'Criterion',
    instanceId: 'dsh-movies',
    profileName: 'acp-movies',
    displayName: 'Haven Cinema Harness (dsh)',
    arkivGroup: 'haven.video.full',
    patrolCron: '20 */6 * * *',
    extraPlugins: [],
    playbookDirName: 'movies',
  }),
  Object.freeze({
    id: 'tv',
    hdIndex: 3,
    botName: 'Showrunner',
    agentName: 'Showrunner',
    instanceId: 'dsh-tv',
    profileName: 'acp-tv',
    displayName: 'Haven Series & Drip Harness (dsh)',
    arkivGroup: 'haven.video.drip.series',
    patrolCron: '35 */6 * * *',
    extraPlugins: [],
    playbookDirName: 'tv',
  }),
  Object.freeze({
    id: 'games',
    hdIndex: 4,
    botName: 'Romulus',
    agentName: 'Romulus',
    instanceId: 'dsh-games',
    profileName: 'acp-games',
    displayName: 'Haven Game Vault Harness (dsh)',
    arkivGroup: 'haven.game.full',
    patrolCron: '50 */6 * * *',
    extraPlugins: [],
    playbookDirName: 'games',
  }),
  Object.freeze({
    id: 'stepmania',
    hdIndex: 5,
    botName: 'Stepper',
    agentName: 'Stepper',
    instanceId: 'dsh-stepmania',
    profileName: 'acp-stepmania',
    displayName: 'Haven StepMania Harness (dsh)',
    arkivGroup: 'haven.game.stepmania',
    patrolCron: '10 1,7,13,19 * * *',
    extraPlugins: [process.env.RHYTHM_ENABLED === '1' ? 'dsh-rhythm' : 'dsh-tool-stepmania'],
    playbookDirName: 'stepmania',
  }),
  Object.freeze({
    id: 'guitar', hdIndex: 6, botName: 'Fretboard', agentName: 'Fretboard',
    instanceId: 'dsh-guitar', profileName: 'acp-guitar',
    displayName: 'Guitar charts (dsh)', arkivGroup: 'haven.guitar.full',
    patrolCron: '25 * * * *', extraPlugins: ['dsh-rhythm'], playbookDirName: 'guitar',
  }),
]);

const defaults = FLEET_DOMAINS.filter(d => d.id !== 'guitar');
export const DEFAULT_DOMAIN_IDS = Object.freeze(defaults.map(d => d.id));

/**
 * Resolve active domain descriptors from `env.HAVEN_DOMAINS` (comma-separated)
 * or return all 5 shipped domains by default. Throws on unknown domain slugs.
 */
export function resolveActiveDomains(env = process.env) {
  const raw = String(env.HAVEN_DOMAINS ?? '').trim();
  if (!raw) return [...defaults];
  const requested = raw
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (requested.length === 0) return [...defaults];
  const byId = new Map(FLEET_DOMAINS.map((d) => [d.id, d]));
  const seen = new Set();
  const out = [];
  for (const id of requested) {
    const spec = byId.get(id);
    if (!spec) {
      throw new Error(`Unknown HAVEN_DOMAINS entry "${id}". Known domains: ${[...byId.keys()].join(', ')}`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(spec);
    }
  }
  return out;
}

/**
 * Look up a single domain descriptor by slug (or undefined if unknown).
 */
export function getDomainSpec(domainId) {
  const clean = String(domainId ?? '').trim().toLowerCase();
  return FLEET_DOMAINS.find((d) => d.id === clean);
}
