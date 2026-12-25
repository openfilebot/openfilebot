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
 *   node /opt/agent/flight-check.mjs --text      # Clean terminal checklist
 *   node /opt/agent/flight-check.mjs --help      # Usage & environment reference
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const { DEFAULT_OFM_PORT, isOfmEnabled } = await import(
  existsSync(new URL('./ofm-core.mjs', import.meta.url)) ? './ofm-core.mjs' : '../ofm-core.mjs'
);

export function formatFlightCheckHelp() {
  return [
    'OpenFileBot Flight Check — secret-free readiness diagnostics (model, indexers, wallets, pairing)',
    '',
    'Usage:',
    '  node /opt/agent/flight-check.mjs [--json | --markdown | --text] [--strict]',
    '  node /opt/agent/flight-check.mjs --help',
    '',
    'Options:',
    '  --json           Emit machine-readable JSON report (default)',
    '  --markdown       Emit Markdown summary card (used by Chief of Staff skill)',
    '  --text, --pretty Emit human-readable terminal checklist',
    '  --strict         Exit 1 when overall status is "error" (default exits 0)',
    '  -h, --help       Show this help message and exit',
    '',
    'Environment variables:',
    '  MODEL_BASE_URL, MODEL_ID, MODEL_API_KEY   Active model config (falls back to /data/keys/model.env)',
    '  ENABLE_OFM=1, OFM_PORT                    Check local Our Free Model loopback gateway health',
    '  PROWLARR_URL                              Prowlarr base URL (default: http://127.0.0.1:9696)',
    '  OMB_PUBLIC_URL                            LAN/public OpenMausBot URL for phone pairing',
  ].join('\n');
}

export function parseFlightCheckArgs(argv = []) {
  let format = 'json';
  let strict = false;
  let help = false;
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--json') {
      format = 'json';
    } else if (arg === '--markdown') {
      format = 'markdown';
    } else if (arg === '--text' || arg === '--pretty') {
      format = 'text';
    } else if (arg === '--strict') {
      strict = true;
    } else {
      throw new Error(`Unknown option "${arg}". Fix: pass --json, --markdown, --text, --strict, or --help.`);
    }
  }
  return { format, strict, help };
}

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
      nextAction: 'Recreate the container with -e MODEL_BASE_URL=... -e MODEL_ID=... -e MODEL_API_KEY=... — or pass -e ENABLE_OFM=1 for zero-key Our Free Model onboarding.',
    };
  }
  if (ofmActive && ofmHealthOk === false) {
    return {
      status: 'error',
      summary: `Our Free Model (OFM) opt-in is enabled (${modelId}), but the local OFM gateway is unreachable.`,
      nextAction: 'Inspect /data/logs/ofm.err.log and run: supervisorctl -s unix:///data/supervisor.sock status ofm',
      modelId,
      ofm: true,
    };
  }
  if (!hasKey) {
    return {
      status: 'warn',
      summary: `Model ${modelId} is configured, but no API key was detected.`,
      nextAction: 'Set -e MODEL_API_KEY=<key> if your endpoint requires authentication (local servers like LM Studio need no key).',
      modelId,
      ...(ofmActive ? { ofm: true } : {}),
    };
  }
  if (unavailableHits > 0) {
    return {
      status: 'warn',
      summary: `Model ${modelId}${ofmActive ? ' (Our Free Model opt-in)' : ''} configured, but OpenMausBot logged ${unavailableHits} "model-unavailable" error(s).`,
      nextAction: ofmActive
        ? 'Check /data/logs/ofm.err.log or free-pool quota limits; consider setting -e MODEL_ID=<model> or switching to a dedicated MODEL_API_KEY for autonomous patrols.'
        : 'Verify MODEL_BASE_URL is reachable from inside the container and MODEL_API_KEY is valid (inspect /data/logs/openmausbot.err.log).',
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
    let nextAction = 'Check Prowlarr health with: supervisorctl -s unix:///data/supervisor.sock status prowlarr (and /data/logs/prowlarr.err.log).';
    if (String(prowlarrError).includes('missing prowlarr.key')) {
      nextAction = 'Wait for first-boot instantiation to finish or verify /data/keys/prowlarr.key exists and is readable.';
    } else if (String(prowlarrError).includes('HTTP 401')) {
      nextAction = 'Prowlarr rejected /data/keys/prowlarr.key (HTTP 401). Sync <ApiKey> in /data/prowlarr/config.xml with /data/keys/prowlarr.key and restart prowlarr.';
    }
    return {
      status: 'error',
      summary: `Prowlarr could not be queried (${prowlarrError}).`,
      nextAction,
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
      nextAction: 'Run: PROWLARR_API_KEY=$(cat /data/keys/prowlarr.key) node /opt/agent/setup-indexers.mjs — or ask OpenFileBot to "Connect a private tracker / indexer".',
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
      nextAction: 'Wait for first boot to finish (or verify -e ACCEPT_HOT_WALLET_RISK=yes was set), then re-run Flight Check.',
      domains: [],
    };
  }
  const treasury = typeof data.treasuryAddress === 'string' && data.treasuryAddress
    ? data.treasuryAddress
    : (typeof data.treasury === 'string'
      ? data.treasury
      : (data.treasury?.address || null));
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
      nextAction: 'Check container startup logs or run: haven-fund addresses',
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
      nextAction: 'Recreate with -e OMB_PUBLIC_URL=http://<your-lan-ip>:8799, or mint a LAN link once with: docker exec <container> openmausbot pair --public-url http://<your-lan-ip>:8799',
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
const LABELS = [
  ['model', 'Model'],
  ['indexers', 'Indexers'],
  ['wallets', 'Wallets'],
  ['pairing', 'Pairing'],
];

export function formatFlightCheckMarkdown(report) {
  const lines = [
    `### OpenFileBot Flight Check — **${BADGE[report.overall] || report.overall}**`,
    '',
  ];
  for (const [key, label] of LABELS) {
    const c = report.checks[key];
    if (!c) continue;
    lines.push(`- **${label}** [${BADGE[c.status] || c.status}]: ${c.summary}`);
    if (c.nextAction) lines.push(`  - *Next:* ${c.nextAction}`);
  }
  return lines.join('\n');
}

export function formatFlightCheckText(report) {
  const lines = [
    `OpenFileBot Flight Check — ${BADGE[report.overall] || report.overall} (${report.generatedAt || 'now'})`,
    '================================================================',
  ];
  for (const [key, label] of LABELS) {
    const c = report.checks[key];
    if (!c) continue;
    const tag = `[${(BADGE[c.status] || c.status).padEnd(5)}]`;
    lines.push(`${tag} ${label.padEnd(9)} ${c.summary}`);
    if (c.nextAction) lines.push(`        Next:     ${c.nextAction}`);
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
  let opts;
  try {
    opts = parseFlightCheckArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`flight-check: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(formatFlightCheckHelp());
    process.exit(0);
  }
  const report = await runFlightCheck();
  if (opts.format === 'markdown') {
    console.log(formatFlightCheckMarkdown(report));
  } else if (opts.format === 'text') {
    console.log(formatFlightCheckText(report));
  } else {
    console.log(JSON.stringify(report, null, 2));
  }
  if (opts.strict && report.overall === 'error') {
    process.exit(1);
  }
}
