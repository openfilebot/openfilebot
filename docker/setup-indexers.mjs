#!/usr/bin/env node
/**
 * setup-indexers.mjs — idempotently ensure public indexers AND any user-configured
 * declarative indexers from `/data/keys/indexers.json` in the in-container Prowlarr.
 *
 * Polls for readiness, skips indexers already added, and applies secret fields from
 * `0600` key files without ever storing secrets in the manifest or logging them.
 * Non-fatal by contract: logs loudly, exits 0 unless Prowlarr never came up.
 *
 * Env:
 *   PROWLARR_API_KEY (required when run as CLI)
 *   INDEXER_MANIFEST_PATH (optional, default `/data/keys/indexers.json`)
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = 'http://127.0.0.1:9696/api/v1';
const WANT_PUBLIC = ['thepiratebay', 'yts', 'limetorrents', 'nyaasi', 'rutor'];
const READY_BUDGET_MS = 180_000;
const DEFAULT_MANIFEST_PATH = '/data/keys/indexers.json';
const FORBIDDEN_SECRET_KEYS = new Set([
  'apikey', 'apiKey', 'api_key', 'password', 'passkey', 'cookie', 'token', 'secret',
]);

/**
 * Validate a declarative indexer manifest object. Rejects any inline secret fields.
 * Pure.
 */
export function validateManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('manifest must be a JSON object');
  }
  if (raw.version !== 1) {
    throw new Error(`unsupported manifest version: ${raw.version}`);
  }
  if (!Array.isArray(raw.indexers)) {
    throw new Error('manifest.indexers must be an array');
  }
  const validated = [];
  for (const [idx, entry] of raw.indexers.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`indexers[${idx}] must be an object`);
    }
    for (const k of Object.keys(entry)) {
      if (FORBIDDEN_SECRET_KEYS.has(k)) {
        throw new Error(`indexers[${idx}] contains forbidden inline secret field "${k}" — use keyFile instead`);
      }
    }
    const definition = String(entry.definition || '').trim();
    if (!definition) throw new Error(`indexers[${idx}].definition is required`);
    const name = String(entry.name || definition).trim();
    const keyFile = entry.keyFile ? String(entry.keyFile).trim() : null;
    if (keyFile && !isAbsolute(keyFile)) {
      throw new Error(`indexers[${idx}].keyFile must be an absolute path`);
    }
    validated.push({
      name,
      definition,
      domains: Array.isArray(entry.domains) ? entry.domains.map(String) : [],
      priority: typeof entry.priority === 'number' ? entry.priority : (keyFile ? 15 : 25),
      enable: entry.enable !== false,
      keyFile,
    });
  }
  return { version: 1, indexers: validated };
}

/**
 * Read a keyFile (either a plain single-line API key or a JSON object mapping
 * Prowlarr field names to values). Returns null if the file is missing/empty.
 */
export function readKeyFile(keyFilePath) {
  if (!keyFilePath || !existsSync(keyFilePath)) return null;
  const raw = readFileSync(keyFilePath, 'utf8').trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`keyFile ${keyFilePath} JSON must be an object`);
    }
    return parsed;
  }
  return { apikey: raw };
}

/**
 * Build a Prowlarr indexer creation payload from a schema + declarative entry +
 * optional secret field map. Never mutates the input schema. Pure.
 */
export function buildIndexerPayload(schema, entry, secrets = null) {
  const payload = {
    ...schema,
    fields: Array.isArray(schema.fields) ? schema.fields.map(f => ({ ...f })) : [],
  };
  delete payload.presets;
  delete payload.sortName;
  delete payload.added;
  payload.name = entry.name || entry.definition;
  payload.enable = entry.enable !== false;
  payload.priority = typeof entry.priority === 'number' ? entry.priority : 25;
  payload.appProfileId = payload.appProfileId || 1;

  if (secrets && typeof secrets === 'object') {
    const lowerSecrets = new Map(
      Object.entries(secrets).map(([k, v]) => [k.toLowerCase(), v]),
    );
    for (const field of payload.fields) {
      const fname = String(field.name || '').toLowerCase();
      if (lowerSecrets.has(fname)) {
        field.value = lowerSecrets.get(fname);
      }
    }
  }
  return payload;
}

/**
 * Idempotently ensure both public and manifest-declared indexers against a
 * Prowlarr API transport. Testable with a mocked `api` function.
 */
export async function ensureIndexers({
  api,
  manifest = null,
  readKey = readKeyFile,
  log = (...a) => console.log('setup-indexers:', ...a),
}) {
  const schemas = await api('GET', '/indexer/schema');
  if (schemas.status !== 200 || !Array.isArray(schemas.json)) {
    throw new Error(`cannot list schemas (HTTP ${schemas.status})`);
  }
  const byDef = new Map(schemas.json.map(s => [String(s.definitionName || '').toLowerCase(), s]));
  const existing = await api('GET', '/indexer');
  const existingList = Array.isArray(existing.json) ? existing.json : [];
  const haveDefs = new Set(existingList.map(i => String(i.definitionName || '').toLowerCase()));
  const haveNames = new Set(existingList.map(i => String(i.name || '').toLowerCase()));

  const results = { added: [], skipped: [], missed: [], failed: [] };

  // 1. Ensure built-in public indexers
  for (const def of WANT_PUBLIC) {
    if (haveDefs.has(def.toLowerCase())) {
      log(`SKIP ${def} (already added)`);
      results.skipped.push(def);
      continue;
    }
    const schema = byDef.get(def.toLowerCase());
    if (!schema) {
      log(`MISS ${def} (no such definition in this Prowlarr)`);
      results.missed.push(def);
      continue;
    }
    const payload = buildIndexerPayload(schema, { name: def, definition: def, priority: 25, enable: true });
    const res = await api('POST', '/indexer', payload);
    if (res.status === 200 || res.status === 201) {
      log(`OK ${def} (id=${res.json?.id})`);
      haveDefs.add(def.toLowerCase());
      haveNames.add(def.toLowerCase());
      results.added.push(def);
    } else {
      log(`FAIL ${def} (HTTP ${res.status}: ${res.text})`);
      results.failed.push(def);
    }
  }

  // 2. Ensure declarative manifest indexers (e.g. private/keyed trackers)
  if (manifest && Array.isArray(manifest.indexers)) {
    for (const entry of manifest.indexers) {
      const defLower = entry.definition.toLowerCase();
      const nameLower = entry.name.toLowerCase();
      if (haveNames.has(nameLower) || haveDefs.has(defLower)) {
        log(`SKIP ${entry.name} (${entry.definition}, already added)`);
        results.skipped.push(entry.name);
        continue;
      }
      const schema = byDef.get(defLower);
      if (!schema) {
        log(`MISS ${entry.name} (no definition "${entry.definition}" in this Prowlarr)`);
        results.missed.push(entry.name);
        continue;
      }
      let secrets = null;
      if (entry.keyFile) {
        try {
          secrets = readKey(entry.keyFile);
        } catch (e) {
          log(`FAIL ${entry.name} (could not read keyFile: ${e.message})`);
          results.failed.push(entry.name);
          continue;
        }
        if (!secrets) {
          log(`SKIP ${entry.name} (keyFile missing or empty: ${entry.keyFile})`);
          results.skipped.push(entry.name);
          continue;
        }
      }
      const payload = buildIndexerPayload(schema, entry, secrets);
      const res = await api('POST', '/indexer', payload);
      if (res.status === 200 || res.status === 201) {
        log(`OK ${entry.name} (${entry.definition}, priority=${payload.priority}, id=${res.json?.id})`);
        haveDefs.add(defLower);
        haveNames.add(nameLower);
        results.added.push(entry.name);
      } else {
        log(`FAIL ${entry.name} (HTTP ${res.status}: ${res.text})`);
        results.failed.push(entry.name);
      }
    }
  }

  return results;
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.includes('-h') || args.includes('--help')) {
    console.log([
      'setup-indexers — Idempotently configure public & declarative private Prowlarr indexers',
      '',
      'Usage:',
      '  PROWLARR_API_KEY=<key> node /opt/agent/setup-indexers.mjs [--help]',
      '',
      'Environment variables:',
      '  PROWLARR_API_KEY        Required Prowlarr API key (read from /data/keys/prowlarr.key)',
      `  INDEXER_MANIFEST_PATH   Optional secret-free manifest JSON (default: ${DEFAULT_MANIFEST_PATH})`,
      '',
      'Security: Manifest entries must never embed inline secrets — point keyFile to a 0600 file.',
    ].join('\n'));
    return;
  }

  const KEY = process.env.PROWLARR_API_KEY;
  if (!KEY) {
    console.error(
      'setup-indexers: PROWLARR_API_KEY is not set. '
      + 'Fix: run with PROWLARR_API_KEY=$(cat /data/keys/prowlarr.key) node /opt/agent/setup-indexers.mjs',
    );
    process.exit(1);
  }

  async function api(method, path, body) {
    const res = await fetch(BASE + path, {
      method,
      headers: { 'X-Api-Key': KEY, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* plain text */ }
    return { status: res.status, json, text: text.slice(0, 300) };
  }

  const deadline = Date.now() + READY_BUDGET_MS;
  let ready = false;
  for (;;) {
    try {
      const { status } = await api('GET', '/system/status');
      if (status === 200) { ready = true; break; }
      if (status === 401) {
        console.error(
          'setup-indexers: API key rejected (HTTP 401) — refusing to continue. '
          + 'Fix: ensure PROWLARR_API_KEY matches <ApiKey> in /data/prowlarr/config.xml.',
        );
        break;
      }
    } catch { /* not up yet */ }
    if (Date.now() > deadline) break;
    await new Promise(r => setTimeout(r, 3000));
  }
  if (!ready) {
    console.error(
      'setup-indexers: Prowlarr never became ready at http://127.0.0.1:9696; indexers left unconfigured. '
      + 'Fix: check supervisorctl -s unix:///data/supervisor.sock status prowlarr and /data/logs/prowlarr.err.log.',
    );
    process.exit(1);
  }

  const manifestPath = process.env.INDEXER_MANIFEST_PATH || DEFAULT_MANIFEST_PATH;
  let manifest = null;
  if (existsSync(manifestPath)) {
    try {
      manifest = validateManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
      console.log(`setup-indexers: loaded manifest ${manifestPath} (${manifest.indexers.length} entries)`);
    } catch (e) {
      console.error(`setup-indexers: invalid manifest ${manifestPath} (${e.message}); continuing with public indexers only`);
    }
  }

  await ensureIndexers({ api, manifest });
  console.log('setup-indexers: done');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runCli().catch(e => {
    console.error('setup-indexers: fatal:', e?.message || e);
    process.exit(1);
  });
}
