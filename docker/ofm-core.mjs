/**
 * ofm-core.mjs — Shared, side-effect-free helpers for optional Our Free Model
 * (`dsh-our-free-model`, OFM) standalone loopback gateway enablement inside
 * OpenFileBot containers (`ENABLE_OFM=1`).
 *
 * Architecture & security invariants:
 *   1. Strictly opt-in (`ENABLE_OFM=1` / `true` / `yes` / `on`), OFF by default:
 *      hot wallet keys live in `/data/keys` and wallet/treasury outputs enter
 *      LLM context, so third-party free pools (OpenCode free lane, Kilo free
 *      pool) are never contacted unless the operator explicitly opts in.
 *   2. Single shared loopback gateway (`127.0.0.1:18900`, `OFM_HOME=/data/ofm`)
 *      instead of 5× per-profile DSH plugin mounts in `:mausbot` (avoids 5×
 *      native bundle unpacking, 5× background timers, and split rate-limit
 *      tracking while keeping ACP stdout pure JSON-RPC).
 *   3. `distribution: "managed"` + `standaloneLanEnabled: false` + `disclaimerAck: 3`
 *      are pre-seeded into `/data/ofm/settings.json` (mode `0600`) with a
 *      cryptographically random `forwardKey` (`ofm-<base64url>`), standing down
 *      in-place self-updaters and LAN exposure while keeping `MODEL_API_KEY`
 *      inside `/data/keys` / process env (never in `config.json` or patches).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';

export const DEFAULT_OFM_PORT = 18900;
export const DEFAULT_OFM_HOME = '/data/ofm';
export const DEFAULT_OFM_CLI = '/opt/ofm/packages/standalone/cli.mjs';
export const DEFAULT_OFM_MODEL_ID = 'combo:recommended-free';
export const OFM_DISCLAIMER_VERSION = 3;

export const OFM_RECOMMENDED_COMBO = Object.freeze({
  id: DEFAULT_OFM_MODEL_ID,
  name: 'Recommended Free Combo',
  models: Object.freeze(['deepseek-v4.1-flash-free', 'glm-5.3-flash-free', 'space-bunny-free']),
  strategy: 'fallback',
  stickyLimit: 1,
  enabled: true,
});

/**
 * Return true iff `ENABLE_OFM` explicitly opts in (`1`, `true`, `yes`, `on`).
 */
export function isOfmEnabled(env = process.env) {
  const raw = String(env?.ENABLE_OFM ?? '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

/**
 * Mint an OFM standalone `forwardKey` (`ofm-<24 random bytes base64url>`).
 */
export function generateOfmKey() {
  return `ofm-${randomBytes(24).toString('base64url')}`;
}

/**
 * Resolve the loopback port for the standalone OFM gateway (`1..65535`).
 */
export function resolveOfmPort(env = process.env) {
  const raw = String(env?.OFM_PORT ?? '').trim();
  if (!raw) return DEFAULT_OFM_PORT;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid OFM_PORT="${raw}" (expected an integer between 1 and 65535; fix with -e OFM_PORT=${DEFAULT_OFM_PORT})`);
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid OFM_PORT="${raw}" (expected an integer between 1 and 65535; fix with -e OFM_PORT=${DEFAULT_OFM_PORT})`);
  }
  return port;
}

/**
 * Resolve the persistent OFM state directory (`OFM_HOME`, default `/data/ofm`).
 */
export function resolveOfmHome(env = process.env) {
  const raw = String(env?.OFM_HOME ?? '').trim();
  return raw || DEFAULT_OFM_HOME;
}

/**
 * Build the loopback OpenAI-compatible `/v1` base URL for OFM standalone.
 */
export function buildOfmBaseUrl(port = DEFAULT_OFM_PORT) {
  return `http://127.0.0.1:${port}/v1`;
}

/**
 * Idempotently pre-seed `<dataDir>/settings.json` (`0600`) for managed container
 * operation before the standalone OFM service starts:
 *   - Generates and persists `forwardKey` + distinct `managementKey` if absent
 *   - Forces `distribution: "managed"`, `updateCheckHours: 0`, `autoReloadWatch: false`
 *   - Forces `standaloneLanEnabled: false` (loopback-only inference boundary)
 *   - Sets `disclaimerAck: 3` so headless/ACP containers are non-interactive
 *   - Seeds `combo:recommended-free` on fresh installs so fallback works out of the box
 */
export function ensureOfmSettings(dataDir = DEFAULT_OFM_HOME, options = {}) {
  const port = options.port ?? DEFAULT_OFM_PORT;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  try { chmodSync(dataDir, 0o700); } catch { /* best effort on non-POSIX fs */ }

  const settingsPath = join(dataDir, 'settings.json');
  let existing = {};
  let hadFile = false;
  if (existsSync(settingsPath)) {
    try {
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed;
        hadFile = true;
      }
    } catch {
      existing = {};
    }
  }

  const forwardKey = typeof existing.forwardKey === 'string' && existing.forwardKey.trim() !== ''
    ? existing.forwardKey.trim()
    : generateOfmKey();

  let managementKey = typeof existing.managementKey === 'string' && existing.managementKey.trim() !== ''
    ? existing.managementKey.trim()
    : generateOfmKey();
  if (managementKey === forwardKey) {
    managementKey = generateOfmKey();
  }

  const combos = Array.isArray(existing.combos) && existing.combos.length > 0
    ? existing.combos
    : (!hadFile ? [structuredClone(OFM_RECOMMENDED_COMBO)] : existing.combos ?? [structuredClone(OFM_RECOMMENDED_COMBO)]);

  const next = {
    version: typeof existing.version === 'number' ? existing.version : 1,
    ...existing,
    enabled: existing.enabled !== false,
    distribution: 'managed',
    updateCheckHours: 0,
    autoReloadWatch: false,
    autoUpdateExtensions: false,
    standalonePort: port,
    standaloneLanEnabled: false,
    disclaimerAck: typeof existing.disclaimerAck === 'number' && existing.disclaimerAck >= OFM_DISCLAIMER_VERSION
      ? existing.disclaimerAck
      : OFM_DISCLAIMER_VERSION,
    forwardKey,
    managementKey,
    combos,
  };

  const tmpPath = `${settingsPath}.${process.pid}.tmp`;
  mkdirSync(dirname(settingsPath), { recursive: true, mode: 0o700 });
  writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(tmpPath, 0o600); } catch { /* best effort */ }
  renameSync(tmpPath, settingsPath);
  try { chmodSync(settingsPath, 0o600); } catch { /* best effort */ }

  return {
    settingsPath,
    dataDir,
    port,
    baseUrl: buildOfmBaseUrl(port),
    forwardKey,
    defaultModelId: String(options.defaultModelId || DEFAULT_OFM_MODEL_ID),
  };
}

/**
 * Derive effective `MODEL_BASE_URL`, `MODEL_ID`, `MODEL_API_KEY`, and `ENABLE_OFM`
 * overrides when `ENABLE_OFM=1` is active. Explicit operator `MODEL_BASE_URL` /
 * `MODEL_ID` / `MODEL_API_KEY` values always win over OFM defaults so operators
 * can pick a specific OFM model (e.g. `MODEL_ID=deepseek-v4.1-flash-free` or
 * `kilo/...`) while letting OFM supply the loopback `baseURL` and `forwardKey`.
 */
export function resolveOfmModelEnv(env = process.env, options = {}) {
  if (!isOfmEnabled(env)) {
    return { enabled: false, envPatch: {} };
  }
  const port = options.port ?? resolveOfmPort(env);
  const dataDir = options.dataDir ?? resolveOfmHome(env);
  const seeded = ensureOfmSettings(dataDir, {
    port,
    defaultModelId: env?.OFM_MODEL_ID,
  });

  const explicitBaseUrl = String(env?.MODEL_BASE_URL ?? '').trim();
  const explicitModelId = String(env?.MODEL_ID ?? '').trim();
  const explicitApiKey = String(env?.MODEL_API_KEY ?? '').trim();
  const ofmModelId = String(env?.OFM_MODEL_ID ?? '').trim() || seeded.defaultModelId;

  const baseUrl = explicitBaseUrl || seeded.baseUrl;
  const usingOfmEndpoint = !explicitBaseUrl || explicitBaseUrl === seeded.baseUrl;

  return {
    enabled: true,
    port: seeded.port,
    dataDir: seeded.dataDir,
    settingsPath: seeded.settingsPath,
    baseUrl,
    modelId: explicitModelId || ofmModelId,
    apiKey: usingOfmEndpoint ? (explicitApiKey || seeded.forwardKey) : explicitApiKey,
    envPatch: {
      ENABLE_OFM: '1',
      OFM_HOME: seeded.dataDir,
      OFM_PORT: String(seeded.port),
      MODEL_BASE_URL: baseUrl,
      MODEL_ID: explicitModelId || ofmModelId,
      MODEL_API_KEY: usingOfmEndpoint ? (explicitApiKey || seeded.forwardKey) : explicitApiKey,
    },
  };
}
