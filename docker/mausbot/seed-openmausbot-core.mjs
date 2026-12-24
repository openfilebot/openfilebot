#!/usr/bin/env node
/**
 * seed-openmausbot-core.mjs — First-boot seeding & idempotent fleet reconciliation
 * for `/data/openmausbot/config.json` and safe POSIX-shell serialization for
 * `/data/keys/model.env`.
 *
 * Pre-wires OpenMausBot with:
 *   - One dedicated `deepseekAgent` engine instance per active Haven domain
 *     (`instances["dsh-<domain>"]` -> `/opt/agent/dsh-acp-wrapper.sh` with
 *     isolated `DSH_HOME=/data/domains/<domain>/dsh` and `HAVEN_DOMAIN=<domain>`),
 *   - Legacy `instances.deepseek` alias pointing at the primary `music` harness,
 *   - `claude`, `codex`, and `grok` so `PRODUCT_FLEET_ADDITIONS` stay alive in Settings.
 *
 * Secrets (API keys, EVM keys, mnemonics, Prowlarr keys) are NEVER written to config.json.
 * User edits in existing `config.json` files are preserved; `reconcileOpenMausBotFleet`
 * only adds missing `dsh-<domain>` instances without overwriting existing entries.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveActiveDomains } from './domains.mjs';

const { DEFAULT_OFM_MODEL_ID, DEFAULT_OFM_PORT, buildOfmBaseUrl, isOfmEnabled } = await import(
  existsSync(new URL('./ofm-core.mjs', import.meta.url)) ? './ofm-core.mjs' : '../ofm-core.mjs'
);

export const DEFAULT_PLAYER_PORT = 18711;

/** The haven-player MCP server entry seeded into OpenMausBot config.json. */
export function buildPlayerMcpServerEntry(env = process.env) {
  const port = Number(env.PLAYER_PORT ?? DEFAULT_PLAYER_PORT) || DEFAULT_PLAYER_PORT;
  return { type: 'http', url: `http://127.0.0.1:${port}/mcp` };
}

export const DEFAULT_DSH_WRAPPER = '/opt/agent/dsh-acp-wrapper.sh';
export const DEFAULT_DSH_HOME = '/data/dsh';
export const DEFAULT_DOMAINS_ROOT = '/data/domains';

const MODEL_ENV_KEYS = [
  'ENABLE_OFM',
  'OFM_HOME',
  'OFM_PORT',
  'OFM_MODEL_ID',
  'MODEL_BASE_URL',
  'MODEL_ID',
  'MODEL_API_KEY',
  'MODEL_API_PROTOCOL',
  // Optional size/reasoning knobs consumed by profile.acp.patch.yml's `spark`
  // provider. Persisted here so they survive container recreation alongside
  // the rest of the MODEL_* set.
  'MODEL_CONTEXT_WINDOW',
  'MODEL_MAX_OUTPUT_TOKENS',
  'MODEL_REASONING_EFFORT',
  'DEEPSEEK_API_KEY',
];

/**
 * POSIX-safe single-quoted shell literal (escapes embedded single quotes as `'\''`).
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Serialize non-empty model-related environment variables as POSIX shell
 * assignments suitable for sourcing from `dsh-acp-wrapper.sh`.
 */
export function formatModelEnv(env = process.env) {
  const lines = [];
  for (const key of MODEL_ENV_KEYS) {
    const raw = env[key];
    if (typeof raw === 'string' && raw.length > 0) {
      lines.push(`${key}=${shellQuote(raw)}`);
    }
  }
  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}

/**
 * Write `/data/keys/model.env` (0600) if any model env vars are present.
 */
export function writeModelEnv(filePath, env = process.env) {
  const body = formatModelEnv(env);
  if (!body) return false;
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileSync(filePath, body, { mode: 0o600 });
  try { chmodSync(filePath, 0o600); } catch { /* best effort */ }
  return true;
}

/**
 * Derive the initial `<provider>/<model>` picker id matching `profile.acp.patch.yml`.
 * Supervisor-spawned processes lack the container's MODEL_* env; the entrypoint
 * persists them to /data/keys/model.env (0600), so read that as fallback.
 */
export function resolveDefaultModelId(env = process.env) {
  const persisted = readPersistedModelEnv(String(env.MODEL_ENV_FILE ?? '').trim() || '/data/keys/model.env');
  const ofmEnabled = isOfmEnabled(env) || (!('ENABLE_OFM' in env) && isOfmEnabled(persisted));
  const ofmPort = Number(env.OFM_PORT ?? persisted.OFM_PORT ?? DEFAULT_OFM_PORT) || DEFAULT_OFM_PORT;
  const ofmModel = String(env.OFM_MODEL_ID ?? persisted.OFM_MODEL_ID ?? '').trim() || DEFAULT_OFM_MODEL_ID;
  const baseUrl = String(env.MODEL_BASE_URL ?? persisted.MODEL_BASE_URL ?? '').trim()
    || (ofmEnabled ? buildOfmBaseUrl(ofmPort) : '');
  const modelId = String(env.MODEL_ID ?? persisted.MODEL_ID ?? '').trim()
    || (ofmEnabled ? ofmModel : '');
  if (baseUrl) {
    return `spark/${modelId || 'default'}`;
  }
  return `deepseek-official/${modelId || 'deepseek-v4-flash'}`;
}

function readPersistedModelEnv(path) {
  const out = {};
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim().replace(/^(['"])([\s\S]*)\1$/, '$2');
  }
  return out;
}

/**
 * Build the `instances` entry for a single specialist domain harness.
 */
export function buildDomainInstanceConfig(domainSpec, env = process.env) {
  const cli = String(env.HAVEN_DSH_WRAPPER ?? '').trim() || DEFAULT_DSH_WRAPPER;
  const domainsRoot = String(env.HAVEN_DOMAINS_ROOT ?? '').trim() || DEFAULT_DOMAINS_ROOT;
  return {
    driver: 'deepseekAgent',
    displayName: domainSpec.displayName,
    icon: { kind: 'preset', preset: 'deepseek' },
    config: { cli },
    environment: {
      DSH_HOME: `${domainsRoot}/${domainSpec.id}/dsh`,
      HAVEN_DOMAIN: domainSpec.id,
      HAVEN_AGENT_NAME: domainSpec.agentName,
      PATROL_CRON: domainSpec.patrolCron,
    },
  };
}

/**
 * Build an OpenMausBot `config.json` document conforming to `appConfigSchema`.
 * Includes `deepseek` (back-compat primary) + `dsh-<domain>` for every active
 * domain alongside `claude`, `codex`, and `grok`.
 */
export function buildInitialOpenMausBotConfig(env = process.env) {
  const defaultModel = resolveDefaultModelId(env);
  const serverName = String(env.OMB_SERVER_NAME ?? '').trim() || 'Haven Web3 Agent';
  const dshHome = String(env.DSH_HOME ?? '').trim() || DEFAULT_DSH_HOME;
  const cli = String(env.HAVEN_DSH_WRAPPER ?? '').trim() || DEFAULT_DSH_WRAPPER;
  const activeDomains = resolveActiveDomains(env);

  const domainInstances = {};
  for (const spec of activeDomains) {
    domainInstances[spec.instanceId] = buildDomainInstanceConfig(spec, env);
  }

  const selection = {
    instanceId: 'deepseek',
    model: defaultModel,
  };

  return {
    computerName: serverName.slice(0, 63),
    defaultModelSelection: selection,
    newBotDefaults: {
      profile: {
        modelSelection: selection,
      },
    },
    mcpServers: { 'haven-player': buildPlayerMcpServerEntry(env) },
    // One-hour room turn timeout: matches OMB_TURN_STALL_MS /
    // OPENMAUS_ACP_PROMPT_IDLE_TIMEOUT_MS and the `spark` provider timeouts
    // so a slow JIT-loaded local model is never cut off mid-turn.
    rooms: { turnTimeoutMinutes: 60 },
    instances: {
      deepseek: {
        driver: 'deepseekAgent',
        displayName: 'Haven Web3 (dsh)',
        icon: { kind: 'preset', preset: 'deepseek' },
        config: { cli },
        environment: {
          DSH_HOME: dshHome,
        },
      },
      ...domainInstances,
      claude: { driver: 'claudeAgent' },
      codex: { driver: 'codex' },
      grok: { driver: 'grokAgent' },
    },
  };
}

/**
 * Seed `<dataDir>/config.json` if it does not already exist.
 * Existing files are left byte-for-byte untouched unless `{ reconcileFleet: true }`
 * is explicitly requested (used on upgraded `:mausbot` volumes that already have an
 * `instances` block from single-agent Harold).
 */
export function seedOpenMausBotConfig(dataDir, env = process.env, options = {}) {
  const configPath = join(dataDir, 'config.json');
  const defaultModel = resolveDefaultModelId(env);
  if (existsSync(configPath)) {
    if (options.reconcileFleet) {
      const reconciled = reconcileOpenMausBotFleet(configPath, env);
      return { created: false, reconciled: reconciled.added, path: configPath, defaultModel };
    }
    return { created: false, path: configPath, defaultModel };
  }
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const doc = buildInitialOpenMausBotConfig(env);
  writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(configPath, 0o600); } catch { /* best effort */ }
  return { created: true, path: configPath, defaultModel };
}

/**
 * Idempotently upsert any missing `dsh-<domain>` engine instances into an existing
 * OpenMausBot `config.json` that already carries an `instances` object, without
 * modifying `computerName`, user-edited instances, or API providers.
 */
export function reconcileOpenMausBotFleet(configPath, env = process.env) {
  if (!existsSync(configPath)) return { updated: false, added: [] };
  let doc;
  try {
    doc = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    return { updated: false, added: [] };
  }
  if (!doc || typeof doc !== 'object' || !doc.instances || typeof doc.instances !== 'object') {
    return { updated: false, added: [] };
  }
  const activeDomains = resolveActiveDomains(env);
  const added = [];
  for (const spec of activeDomains) {
    if (!doc.instances[spec.instanceId]) {
      doc.instances[spec.instanceId] = buildDomainInstanceConfig(spec, env);
      added.push(spec.instanceId);
    }
  }
  if (!doc.mcpServers || typeof doc.mcpServers !== 'object') doc.mcpServers = {};
  if (!doc.mcpServers['haven-player']) {
    doc.mcpServers['haven-player'] = buildPlayerMcpServerEntry(env);
    added.push('mcpServers.haven-player');
  }
  if (added.length === 0) return { updated: false, added: [] };
  writeFileSync(configPath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  try { chmodSync(configPath, 0o600); } catch { /* best effort */ }
  return { updated: true, added };
}
