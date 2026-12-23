#!/usr/bin/env node
/**
 * flight-check.mjs — Truthful, secret-free readiness check ("Flight Check")
 * for the OpenFileBot / OpenMausBot container.
 *
 * Checks exactly four user-facing surfaces without ever printing secrets:
 *   1. model    — configured MODEL_BASE_URL/MODEL_ID + recent model-unavailable errors
 *   2. indexers — Prowlarr enabled count, Cloudflare-blocked defaults, keyed count
 *   3. wallets  — public Treasury Inbox + per-domain addresses (never reads *.key)
 *   4. pairing  — LAN/public vs loopback OMB_PUBLIC_URL + recent pairing errors
 *
 * Usage:
 *   node /opt/agent/flight-check.mjs             # JSON (default)
 *   node /opt/agent/flight-check.mjs --json      # JSON
 *   node /opt/agent/flight-check.mjs --markdown  # Plain-English summary card
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { DEFAULT_OFM_PORT, isOfmEnabled } = await import(
  existsSync(new URL('./ofm-core.mjs', import.meta.url)) ? './ofm-core.mjs' : '../ofm-core.mjs'
);

function safeRead(path) {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text || '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)\s*$/.exec(raw);
    if (!m) continue;
    out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}

export function parseFailedIndexers(logText) {
  const failed = [];
  const text = String(logText || '');
  const re = /\bFAIL\s+([^\s(]+)\s*\(([\s\S]*?)\)\s*(?:\r?\n|$)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[1];
    const body = m[2].replace(/\s+/g, ' ').trim();
    const reason = /cloudflare/i.test(body)
      ? 'blocked by Cloudflare'
      : body.slice(0, 80);
    if (!failed.some(f => f.name === name)) {
      failed.push({ name, reason });
    }
  }
  return failed;
}

export function isLoopbackUrl(rawUrl) {
  if (!rawUrl) return true;
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return true;
  }
}

export function evaluateModelCheck({ env, modelEnv, ombErrLog, ofmHealthOk }) {
  const baseUrl = env.MODEL_BASE_URL || modelEnv.MODEL_BASE_URL || '';
  const modelId = env.MODEL_ID || modelEnv.MODEL_ID || '';
  const hasKey = Boolean(env.MODEL_API_KEY || modelEnv.MODEL_API_KEY);
  const ofmActive = isOfmEnabled(env) || (!('ENABLE_OFM' in env) && isOfmEnabled(modelEnv));
  const unavailableHits = (String(ombErrLog || '').match(/model-unavailable/gi) || []).length;

  if (!baseUrl || !modelId) {
    return {
      status: 'error',
      summary: 'Model is not configured.',
      nextAction: 'Recreate the container with MODEL_BASE_URL, MODEL_ID, and MODEL_API_KEY — or pass -e ENABLE_OFM=1 for zero-key Our Free Model onboarding.',
    };
  }
  if (ofmActive && ofmHealthOk === false) {
    return {
      status: 'error',
      summary: `Our Free Model (OFM) opt-in is enabled (${modelId}), but the local OFM gateway is unreachable.`,
      nextAction: 'Inspect /data/logs/ofm.err.log and supervisorctl status ofm.',
      modelId,
      ofm: true,
    };
  }
  if (!hasKey) {
    return {
      status: 'warn',
      summary: `Model ${modelId} is configured, but no API key was detected.`,
      nextAction: 'Set MODEL_API_KEY if your endpoint requires authentication.',
      modelId,
      ...(ofmActive ? { ofm: true } : {}),
    };
  }
  if (unavailableHits > 0) {
    return {
      status: 'warn',
      summary: `Model ${modelId}${ofmActive ? ' (Our Free Model opt-in)' : ''} configured, but OpenMausBot logged ${unavailableHits} "model-unavailable" error(s).`,
      nextAction: ofmActive
        ? 'Check /data/logs/ofm.err.log or free-pool quota limits; consider setting MODEL_ID or switching to a dedicated key for autonomous patrols.'
        : 'Verify your model endpoint is reachable and your API key is valid.',
      modelId,
      ...(ofmActive ? { ofm: true } : {}),
    };
  }
  return {
    status: 'ok',
    summary: ofmActive
      ? `Model ready (${modelId} via local Our Free Model loopback gateway).`
      : `Model ready (${modelId}).`,
    modelId,
    ...(ofmActive ? { ofm: true } : {}),
  };
}

export function evaluateIndexersCheck({ indexers, prowlarrError, setupLog }) {
  const failedDefaults = parseFailedIndexers(setupLog);
  if (prowlarrError) {
    return {
      status: 'error',
      summary: `Prowlarr could not be queried (${prowlarrError}).`,
      nextAction: 'Check that Prowlarr is running on container port 9696.',
      enabledCount: 0,
      keyedCount: 0,
      failedDefaults,
    };
  }
  const list = Array.isArray(indexers) ? indexers : [];
  const enabled = list.filter(i => i?.enable === true);
  const keyed = enabled.filter(i => {
    const fields = Array.isArray(i?.fields) ? i.fields : [];
    return fields.some(f => /^(apikey|apiKey|passkey|cookie)$/i.test(f?.name || '') && f?.value);
  });

  if (enabled.length === 0) {
    return {
      status: 'error',
      summary: 'No Prowlarr indexers are enabled.',
      nextAction: 'Ask OpenFileBot to "Connect a private tracker / indexer".',
      enabledCount: 0,
      keyedCount: 0,
      failedDefaults,
    };
  }
  const blockedNote = failedDefaults.length > 0
    ? ` Blocked defaults: ${failedDefaults.map(f => `${f.name} (${f.reason})`).join(', ')}.`
    : '';
  if (keyed.length === 0) {
    return {
      status: 'warn',
      summary: `${enabled.length} public indexer(s) enabled; 0 private/keyed trackers connected.${blockedNote}`,
      nextAction: 'For stronger music/media results, ask OpenFileBot to "Connect a private tracker / indexer".',
      enabledCount: enabled.length,
      keyedCount: 0,
      failedDefaults,
    };
  }
  return {
    status: failedDefaults.length > 0 ? 'warn' : 'ok',
    summary: `${enabled.length} indexer(s) enabled (${keyed.length} private/keyed).${blockedNote}`,
    ...(failedDefaults.length > 0 ? { nextAction: 'Blocked public indexers are skipped automatically; private trackers remain active.' } : {}),
    enabledCount: enabled.length,
    keyedCount: keyed.length,
    failedDefaults,
  };
}

export function evaluateWalletsCheck({ fleetWallets }) {
  const data = fleetWallets && typeof fleetWallets === 'object' ? fleetWallets : null;
  if (!data) {
    return {
      status: 'warn',
      summary: 'Wallet manifest not found yet (/data/keys/fleet-wallets.json).',
      nextAction: 'Wait for first boot to finish, then re-run Flight Check.',
      domains: [],
    };
  }
  const treasury = typeof data.treasury === 'string'
    ? data.treasury
    : (data.treasury?.address || null);
  const domainsObj = data.domains && typeof data.domains === 'object' ? data.domains : {};
  const domains = Object.entries(domainsObj).map(([domain, info]) => ({
    domain,
    address: typeof info === 'string' ? info : (info?.address || ''),
    source: typeof info === 'object' && info?.source ? String(info.source) : 'unknown',
  })).filter(d => d.address);

  if (!treasury && domains.length === 0) {
    return {
      status: 'warn',
      summary: 'No public wallet addresses found in fleet-wallets.json.',
      nextAction: 'Check container startup logs or run: node /opt/agent/haven-fund.mjs status',
      domains: [],
    };
  }
  return {
    status: 'ok',
    summary: `${domains.length} domain wallet(s) loaded${treasury ? ` · Treasury ${treasury}` : ''} (testnet only; no private keys exposed).`,
    nextAction: 'Fund on testnet (Sepolia / Filecoin Calibration) via Treasury, then run: haven-fund disperse --dry-run',
    treasury,
    domains,
  };
}

export function evaluatePairingCheck({ env, ombErrLog }) {
  const publicUrl = env.OMB_PUBLIC_URL || '';
  const refusedHits = (String(ombErrLog || '').match(/pairing refused/gi) || []).length;
  if (!publicUrl || isLoopbackUrl(publicUrl)) {
    return {
      status: 'warn',
      summary: `OMB_PUBLIC_URL is ${publicUrl || 'unset'} (loopback only — phone/LAN pairing links won't work from another device).`,
      nextAction: 'Set -e OMB_PUBLIC_URL=http://<your-lan-ip>:8799 when recreating the container.',
      publicUrl: publicUrl || null,
    };
  }
  if (refusedHits > 0) {
    return {
      status: 'warn',
      summary: `Pairing URL is ${publicUrl}, with ${refusedHits} recent expired/wrong code attempt(s).`,
      nextAction: 'Mint a fresh single-use code with: docker exec <container> openmausbot pair',
      publicUrl,
    };
  }
  return {
    status: 'ok',
    summary: `Pairing URL ready (${publicUrl}).`,
    publicUrl,
  };
}

export function computeOverallStatus(checks) {
  const statuses = Object.values(checks).map(c => c.status);
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('warn')) return 'warn';
  return 'ok';
}

export async function runFlightCheck(deps = {}) {
  const env = deps.env ?? process.env;
  const read = deps.readFile ?? safeRead;
  const fetchFn = deps.fetch ?? globalThis.fetch;

  const modelEnv = parseEnvFile(read('/data/keys/model.env'));
  const ombErrLog = read('/data/logs/openmausbot.err.log');
  const setupLog = read('/data/logs/setup-indexers.log');
  const prowlarrKey = read('/data/keys/prowlarr.key').trim();

  let fleetWallets = null;
  try {
    const raw = read('/data/keys/fleet-wallets.json');
    if (raw) fleetWallets = JSON.parse(raw);
  } catch {
    fleetWallets = null;
  }

  let indexers = [];
  let prowlarrError = null;
  const prowlarrUrl = (env.PROWLARR_URL || 'http://127.0.0.1:9696').replace(/\/+$/, '');
  try {
    if (!prowlarrKey) {
      prowlarrError = 'missing prowlarr.key';
    } else {
      const res = await fetchFn(`${prowlarrUrl}/api/v1/indexer`, {
        headers: { 'X-Api-Key': prowlarrKey },
        signal: AbortSignal.timeout(4000),
      });
      if (!res.ok) {
        prowlarrError = `HTTP ${res.status}`;
      } else {
        indexers = await res.json();
      }
    }
  } catch (err) {
    prowlarrError = err instanceof Error ? err.message : String(err);
  }

  let ofmHealthOk;
  const ofmActive = isOfmEnabled(env) || (!('ENABLE_OFM' in env) && isOfmEnabled(modelEnv));
  if (ofmActive) {
    const ofmPort = Number(env.OFM_PORT || modelEnv.OFM_PORT || DEFAULT_OFM_PORT) || DEFAULT_OFM_PORT;
    try {
      const res = await fetchFn(`http://127.0.0.1:${ofmPort}/health`, {
        signal: AbortSignal.timeout(3000),
      });
      ofmHealthOk = Boolean(res?.ok);
    } catch {
      ofmHealthOk = false;
    }
  }

  const checks = {
    model: evaluateModelCheck({ env, modelEnv, ombErrLog, ofmHealthOk }),
    indexers: evaluateIndexersCheck({ indexers, prowlarrError, setupLog }),
    wallets: evaluateWalletsCheck({ fleetWallets }),
    pairing: evaluatePairingCheck({ env, ombErrLog }),
  };

  return {
    generatedAt: new Date().toISOString(),
    overall: computeOverallStatus(checks),
    checks,
  };
}

const BADGE = { ok: 'OK', warn: 'WARN', error: 'ERROR' };

export function formatFlightCheckMarkdown(report) {
  const lines = [
    `### OpenFileBot Flight Check — **${BADGE[report.overall] || report.overall}**`,
    '',
  ];
  const labels = [
    ['model', 'Model'],
    ['indexers', 'Indexers'],
    ['wallets', 'Wallets'],
    ['pairing', 'Pairing'],
  ];
  for (const [key, label] of labels) {
    const c = report.checks[key];
    if (!c) continue;
    lines.push(`- **${label}** [${BADGE[c.status] || c.status}]: ${c.summary}`);
    if (c.nextAction) lines.push(`  - *Next:* ${c.nextAction}`);
  }
  return lines.join('\n');
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
})();
if (isMain) {
  const report = await runFlightCheck();
  if (process.argv.includes('--markdown')) {
    console.log(formatFlightCheckMarkdown(report));
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
}
