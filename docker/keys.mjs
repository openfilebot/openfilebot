#!/usr/bin/env node
/**
 * keys.mjs — first-boot & idempotent multi-domain key instantiation.
 *
 * Modes:
 *   1. Single-wallet mode (headless XMTP container default):
 *        node keys.mjs [--no-xmtp] <outdir>
 *      Generates `evm.key`, `evm.address`, `icp.pem`, `icp.seed`,
 *      `icp.principal`, and (unless `--no-xmtp`) `inbox.id`.
 *
 *   2. Multi-domain HD fleet mode (OpenMausBot multi-agent container):
 *        node keys.mjs --no-xmtp --domains music,movies,tv,games,stepmania <outdir>
 *      Generates (or reuses on volume upgrade):
 *        master.mnemonic              12-word BIP-39 English mnemonic (0600)
 *        evm-treasury.{key,address}   BIP-44 m/44'/60'/0'/0/0 Treasury Inbox
 *        evm-<domain>.{key,address}   Isolated per-domain hot EVM wallets (indices 1..N)
 *        evm.{key,address}            Primary alias (points to `music` / legacy wallet)
 *        icp.{pem,seed,principal}     Container ICP ed25519 identity
 *        fleet-wallets.json           Public-only address directory (0644, zero secrets)
 *
 * Upgrade & BYOK rules:
 *   - Never rotates an existing key file on disk (`evm-<domain>.key` or `icp.pem`).
 *   - If legacy `evm.key` already exists on an upgraded `/data/keys` volume and
 *     `evm-music.key` does not yet exist, `music` (Harold) adopts `evm.key` so
 *     existing testnet funds, Filecoin Pay deposits, Arkiv records, and Bankr
 *     royalties remain intact!
 *   - Per-domain BYOK env vars `AGENT_EVM_KEY_<DOMAIN>` (e.g. `AGENT_EVM_KEY_MOVIES`)
 *     override HD derivation for that domain; `AGENT_EVM_KEY` overrides single-wallet
 *     mode (or `music` in fleet mode when `AGENT_EVM_KEY_MUSIC` is unset).
 *   - Everything secret stays mode 0600 and is NEVER printed to stdout.
 */

import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export function formatKeysHelp() {
  return [
    'keys.mjs — Idempotent EVM, ICP, and multi-domain HD wallet instantiation (0600 secrets)',
    '',
    'Usage:',
    '  node keys.mjs [--no-xmtp] <outdir>',
    '  node keys.mjs --no-xmtp --domains music,movies,tv,games,stepmania <outdir>',
    '  node keys.mjs --help',
    '',
    'Options:',
    '  --no-xmtp              Skip XMTP inbox.id derivation (used by OpenMausBot containers)',
    '  --domains <csv>        Enable multi-domain HD fleet mode (Treasury Inbox index 0 + per-domain keys)',
    '  -h, --help             Show this help message and exit (never touches disk)',
    '',
    'BYOK environment overrides (validated before writing anything):',
    '  AGENT_EVM_KEY            0x + 64-hex private key (single-wallet mode, or music in fleet mode)',
    '  AGENT_EVM_KEY_<DOMAIN>   Per-domain private key override (e.g. AGENT_EVM_KEY_STEPMANIA)',
    '  AGENT_EVM_KEY_TREASURY   Treasury Inbox (index 0) private key override',
    '  AGENT_MASTER_MNEMONIC    Optional BIP-39 mnemonic used on fresh fleet initialization',
    '',
    'Security: Secret files stay mode 0600 and are never printed to stdout; existing keys are never rotated.',
  ].join('\n');
}

export function parseKeysArgs(argv = []) {
  let skipXmtp = false;
  let domainsArg = '';
  let outdir = '';
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
    } else if (arg === '--no-xmtp') {
      skipXmtp = true;
    } else if (arg === '--domains') {
      const next = argv[i + 1];
      if (!next || next.startsWith('-')) {
        throw new Error('Option "--domains" requires a comma-separated list (e.g. --domains music,movies,tv,games,stepmania).');
      }
      domainsArg = next;
      i += 1;
    } else if (arg.startsWith('--domains=')) {
      domainsArg = arg.slice('--domains='.length);
      if (!domainsArg.trim()) {
        throw new Error('Option "--domains=" requires at least one domain slug (e.g. --domains=music,stepmania).');
      }
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option "${arg}". Fix: run 'node keys.mjs --help' for usage.`);
    } else if (!outdir) {
      outdir = arg;
    } else {
      throw new Error(`Unexpected extra argument "${arg}". Fix: usage is 'node keys.mjs [--no-xmtp] [--domains d1,d2,...] <outdir>'.`);
    }
  }

  const domains = domainsArg
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return { skipXmtp, domains, outdir, help };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** IEEE CRC32 of buf as unsigned int. */
function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32, no padding. */
function base32Encode(buf) {
  let out = '';
  let bits = 0;
  let width = 0;
  for (const byte of buf) {
    bits = (bits << 8) | byte;
    width += 8;
    while (width >= 5) {
      width -= 5;
      out += B32[(bits >>> width) & 31];
    }
  }
  if (width > 0) out += B32[(bits << (5 - width)) & 31];
  return out;
}

/**
 * Self-authenticating ICP principal text for an ed25519 SPKI DER public key:
 * crc32(sha224(der) || 0x02) prepended, base32, lowercase, dashed per 5 chars.
 */
export function principalFromDerPubkey(der) {
  const digest = createHash('sha224').update(der).digest();
  const bytes = Buffer.concat([digest, Buffer.from([0x02])]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(bytes));
  return base32Encode(Buffer.concat([checksum, bytes])).toLowerCase().replace(/(.{5})(?=.)/g, '$1-');
}

/**
 * Validate a user-supplied EVM private key and return its canonical form
 * (lowercase 0x hex). Throws on anything else, before any file is written.
 */
export function normalizeEvmKey(input, envLabel = 'AGENT_EVM_KEY') {
  const key = String(input ?? '').trim().toLowerCase();
  if (!/^0x[0-9a-f]{64}$/.test(key)) {
    throw new Error(
      `${envLabel} must be a 0x-prefixed 32-byte hex private key (64 hex chars). `
      + `Fix: pass a valid 0x... key or unset ${envLabel} to auto-generate one.`,
    );
  }
  return key;
}

/**
 * Canonical BIP-44 Ethereum HD index assignment for known domains, with
 * deterministic collision-free fallback (indices >= 100) for custom domains.
 */
const KNOWN_DOMAIN_INDICES = Object.freeze({
  treasury: 0,
  music: 1,
  movies: 2,
  tv: 3,
  games: 4,
  stepmania: 5,
  guitar: 6,
});

export function domainHdIndex(domainId, usedIndices = new Set()) {
  const clean = String(domainId ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(clean)) {
    throw new Error(`Invalid domain slug "${domainId}". Fix: use lowercase alphanumeric slugs (e.g. music, movies, tv, games, stepmania).`);
  }
  if (Object.prototype.hasOwnProperty.call(KNOWN_DOMAIN_INDICES, clean)) {
    const idx = KNOWN_DOMAIN_INDICES[clean];
    usedIndices.add(idx);
    return idx;
  }
  const digest = createHash('sha256').update(`haven-domain:${clean}`).digest();
  let candidate = 100 + (digest.readUInt16BE(0) % 10_000);
  while (usedIndices.has(candidate)) candidate += 1;
  usedIndices.add(candidate);
  return candidate;
}

function writeSecret(path, data) {
  writeFileSync(path, data, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* best effort on non-POSIX fs */ }
}

function writePublic(path, data) {
  writeFileSync(path, data, { mode: 0o644 });
}

function bytesToHexKey(bytes) {
  return `0x${Buffer.from(bytes).toString('hex').toLowerCase()}`;
}

/**
 * Instantiate or reconcile single-wallet OR multi-domain fleet keys in `outdir`.
 * Exported for unit tests with injectable `accountsMod` (`viem/accounts`) and `env`.
 */
export async function instantiateKeys({
  outdir,
  domains = [],
  skipXmtp = false,
  env = process.env,
  accountsMod = null,
  xmtpMod = null,
}) {
  if (!outdir) throw new Error('outdir is required (e.g. /data/keys)');
  mkdirSync(outdir, { recursive: true, mode: 0o700 });
  try { chmodSync(outdir, 0o700); } catch { /* best effort */ }

  const accounts = accountsMod ?? (await import('viem/accounts'));
  const {
    english,
    generateMnemonic,
    generatePrivateKey,
    mnemonicToAccount,
    privateKeyToAccount,
  } = accounts;

  const cleanDomains = domains
    .map((d) => String(d).trim().toLowerCase())
    .filter(Boolean);

  // Pre-validate any provided BYOK keys before writing a single file.
  const globalProvidedRaw = String(env.AGENT_EVM_KEY ?? '').trim();
  const globalProvided = globalProvidedRaw ? normalizeEvmKey(globalProvidedRaw, 'AGENT_EVM_KEY') : null;
  const domainOverrides = new Map();
  for (const domain of cleanDomains) {
    const envName = `AGENT_EVM_KEY_${domain.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
    const raw = String(env[envName] ?? '').trim();
    if (raw) {
      domainOverrides.set(domain, normalizeEvmKey(raw, envName));
    }
  }
  const treasuryProvidedRaw = String(env.AGENT_EVM_KEY_TREASURY ?? '').trim();
  const treasuryProvided = treasuryProvidedRaw
    ? normalizeEvmKey(treasuryProvidedRaw, 'AGENT_EVM_KEY_TREASURY')
    : null;

  // ── ICP (ed25519, idempotent across restarts/upgrades) ───────────
  let principal;
  const icpPemPath = join(outdir, 'icp.pem');
  const icpPrincipalPath = join(outdir, 'icp.principal');
  if (existsSync(icpPemPath) && existsSync(icpPrincipalPath)) {
    principal = readFileSync(icpPrincipalPath, 'utf8').trim();
  } else {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
    const pkcs8Pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    const seedHex = Buffer.from(privateKey.export({ format: 'jwk' }).d, 'base64url').toString('hex');
    principal = principalFromDerPubkey(spkiDer);
    if (!/^[a-z0-9-]+$/.test(principal) || !principal.includes('-')) {
      throw new Error('derived invalid ICP principal');
    }
    writeSecret(icpPemPath, pkcs8Pem);
    writeSecret(join(outdir, 'icp.seed'), `${seedHex}\n`);
    writePublic(icpPrincipalPath, `${principal}\n`);
  }

  // ── Mode 1: Single-wallet mode (headless container compatibility) ─
  if (cleanDomains.length === 0) {
    const evmKeyPath = join(outdir, 'evm.key');
    const evmAddrPath = join(outdir, 'evm.address');
    let evmKey;
    if (existsSync(evmKeyPath)) {
      evmKey = normalizeEvmKey(readFileSync(evmKeyPath, 'utf8'), 'evm.key');
    } else {
      evmKey = globalProvided ?? generatePrivateKey();
      writeSecret(evmKeyPath, `${evmKey}\n`);
    }
    const evmAddress = privateKeyToAccount(evmKey).address;
    if (!/^0x[0-9a-fA-F]{40}$/.test(evmAddress)) throw new Error('derived invalid EVM address');
    writePublic(evmAddrPath, `${evmAddress}\n`);

    let inboxId;
    if (!skipXmtp) {
      const xmtp = xmtpMod ?? (await import('@xmtp/node-sdk'));
      inboxId = xmtp.generateInboxId({
        identifier: evmAddress.toLowerCase(),
        identifierKind: xmtp.IdentifierKind.Ethereum,
      });
      if (!/^[0-9a-f]{64}$/.test(inboxId)) {
        throw new Error(`derived invalid inbox id: ${String(inboxId).slice(0, 32)}`);
      }
      writePublic(join(outdir, 'inbox.id'), `${inboxId}\n`);
    }
    return inboxId
      ? { evmAddress, icpPrincipal: principal, inboxId }
      : { evmAddress, icpPrincipal: principal };
  }

  // ── Mode 2: Multi-domain HD Fleet mode ───────────────────────────
  const mnemonicPath = join(outdir, 'master.mnemonic');
  let mnemonic;
  if (existsSync(mnemonicPath)) {
    mnemonic = readFileSync(mnemonicPath, 'utf8').trim();
  } else {
    const providedMnemonic = String(env.AGENT_MASTER_MNEMONIC ?? '').trim();
    mnemonic = providedMnemonic || generateMnemonic(english);
    writeSecret(mnemonicPath, `${mnemonic}\n`);
  }

  const deriveHdKey = (addressIndex) => {
    const acct = mnemonicToAccount(mnemonic, { addressIndex });
    const privBytes = acct.getHdKey().privateKey;
    if (!privBytes) throw new Error(`HD derivation returned empty private key at index ${addressIndex}`);
    return normalizeEvmKey(bytesToHexKey(privBytes), `HD[${addressIndex}]`);
  };

  // Index 0: Treasury Inbox wallet (for single-address operator funding + disperse).
  const usedIndices = new Set([0]);
  const treasuryKeyPath = join(outdir, 'evm-treasury.key');
  const treasuryAddrPath = join(outdir, 'evm-treasury.address');
  let treasuryKey;
  if (existsSync(treasuryKeyPath)) {
    treasuryKey = normalizeEvmKey(readFileSync(treasuryKeyPath, 'utf8'), 'evm-treasury.key');
  } else {
    treasuryKey = treasuryProvided ?? deriveHdKey(0);
    writeSecret(treasuryKeyPath, `${treasuryKey}\n`);
  }
  const treasuryAddress = privateKeyToAccount(treasuryKey).address;
  writePublic(treasuryAddrPath, `${treasuryAddress}\n`);

  // Legacy volume check: if `/data/keys/evm.key` existed BEFORE fleet derivation,
  // `music` (Harold) adopts it so existing funds/storage deals/entities are preserved!
  const legacyEvmKeyPath = join(outdir, 'evm.key');
  const legacyKeyOnDisk = existsSync(legacyEvmKeyPath)
    ? normalizeEvmKey(readFileSync(legacyEvmKeyPath, 'utf8'), 'evm.key')
    : null;

  const domainWallets = {};
  for (const domain of cleanDomains) {
    const idx = domainHdIndex(domain, usedIndices);
    const keyPath = join(outdir, `evm-${domain}.key`);
    const addrPath = join(outdir, `evm-${domain}.address`);
    let key;
    let source;
    if (existsSync(keyPath)) {
      key = normalizeEvmKey(readFileSync(keyPath, 'utf8'), `evm-${domain}.key`);
      source = 'existing';
    } else if (domainOverrides.has(domain)) {
      key = domainOverrides.get(domain);
      source = 'env';
      writeSecret(keyPath, `${key}\n`);
    } else if (domain === 'music' && legacyKeyOnDisk) {
      key = legacyKeyOnDisk;
      source = 'legacy-evm-key';
      writeSecret(keyPath, `${key}\n`);
    } else if (domain === 'music' && globalProvided) {
      key = globalProvided;
      source = 'env-global';
      writeSecret(keyPath, `${key}\n`);
    } else {
      key = deriveHdKey(idx);
      source = `hd:m/44'/60'/0'/0/${idx}`;
      writeSecret(keyPath, `${key}\n`);
    }
    const address = privateKeyToAccount(key).address;
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw new Error(`derived invalid EVM address for domain ${domain}`);
    }
    writePublic(addrPath, `${address}\n`);
    domainWallets[domain] = {
      domain,
      address,
      hdIndex: idx,
      source,
    };
  }

  // Keep legacy `evm.key` / `evm.address` populated (pointing at `music` or first domain)
  // so any single-wallet tool or upgrade probe always finds a valid primary key.
  const primaryDomain = domainWallets.music ? 'music' : cleanDomains[0];
  const primaryKey = readFileSync(join(outdir, `evm-${primaryDomain}.key`), 'utf8').trim();
  const primaryAddress = domainWallets[primaryDomain].address;
  if (!legacyKeyOnDisk) {
    writeSecret(legacyEvmKeyPath, `${primaryKey}\n`);
  }
  writePublic(join(outdir, 'evm.address'), `${privateKeyToAccount(readFileSync(legacyEvmKeyPath, 'utf8').trim()).address}\n`);

  const fleetSummary = {
    version: 1,
    treasuryAddress,
    evmAddress: primaryAddress,
    icpPrincipal: principal,
    domains: domainWallets,
  };
  writePublic(join(outdir, 'fleet-wallets.json'), `${JSON.stringify(fleetSummary, null, 2)}\n`);
  return fleetSummary;
}

async function main() {
  let opts;
  try {
    opts = parseKeysArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`keys: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (opts.help) {
    console.log(formatKeysHelp());
    return;
  }
  if (!opts.outdir) {
    console.error('keys: missing required <outdir> argument.');
    console.error('usage: node keys.mjs [--no-xmtp] [--domains d1,d2,...] <outdir>');
    console.error("Run 'node keys.mjs --help' for options and BYOK env vars.");
    process.exit(2);
  }

  const summary = await instantiateKeys({
    outdir: opts.outdir,
    domains: opts.domains,
    skipXmtp: opts.skipXmtp,
  });
  console.log(JSON.stringify(summary));
}

const invokedAsMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedAsMain) {
  main().catch((err) => {
    console.error(`keys: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
