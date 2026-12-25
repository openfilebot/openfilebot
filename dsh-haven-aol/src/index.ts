/**
 * dsh-haven-aol — Haven-AOL token-gated decryption for dsh.
 *
 * `ctx.aol` (AolRuntime) plus six model-facing tools over the `haven-aol`
 * TS SDK and the ICP backend canister:
 *
 * - `aol_gate_info` — parse any-version gate metadata (v1/v3/v4). Pure read.
 * - `aol_epoch` — current 30-day epoch + rollover. Pure read.
 * - `aol_market_cap` — live v4 market cap in whole reserve units. Read.
 * - `aol_decrypt` — end-to-end gated decrypt (v1/v3/v4 dispatch). Execute.
 * - `aol_seal` — seal a file under a new token gate (v1/v3/v4). Execute.
 * - `aol_attest_holding` — canister-signed holding attestation for media
 *   records (`payload.attn`, haven-cli single shape). Execute.
 *
 * Custody: the EIP-712 gate signature is the only signing operation and it
 * goes through the signGate seam (default fail-loud AolSigningError —
 * ctx.wallet.signMessage is EIP-191, the canister needs a raw EIP-712 digest
 * signature; see README spike). Keys never appear in outputs or events;
 * epoch/vetKeys persist to keyStorePath when configured, else stay in
 * memory (see ./keyStore.ts).
 *
 * Deferred, deliberately absent: batch (Merkle) attestation — single-record
 * `aol_attest_holding` covers one release per call; batch only pays past
 * dozens of records per run.
 *
 * @module dsh-haven-aol
 */

import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { basename } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from 'dsh-wallet'
import { AolRuntime, type Chain, type GateSummary } from './aol.ts'
import type { HavenSingleAttestation } from './attest.ts'
import { writeKeySidecar, type KeySidecar } from './keyRef.ts'
import type { SignGate } from './aol.ts'
import { signGateFromTestKey } from './test_signer.ts'
import type { AolDecryptedEvent, AolSealedEvent } from './types.ts'

export { AolRuntime, HavenAolError, describeGateError, freshNonce, type Chain, type SignGate } from './aol.ts'
export type { SealParams, SealResult } from './aol.ts'
export { EpochAesKeyCache, VetKeyCache, makeEpochCacheKey, vetKeySlot } from './keyCache.ts'
export type { EpochAesKey, EpochBucket } from './keyCache.ts'
export { KEY_STORE_VERSION, loadKeyStore, saveKeyStore } from './keyStore.ts'
export { keyRefFor, keyRefOfSidecar, readKeySidecar, resolveKeyRef, writeKeySidecar, type KeySidecar } from './keyRef.ts'
export type { AolDecryptedEvent, AolSealedEvent, AolSigningError } from './types.ts'

/** Cordis plugin name. */
export const name = 'haven-aol'
/**
 * Only the tool registry blocks mounting. The wallet is best-effort via
 * ctx.get(): reads (gate_info/epoch/market_cap) never sign, and aol_decrypt
 * fails loud with an actionable error when no wallet is mounted.
 */
// 'wallet': decrypt signs the EIP-712 gate request via requireWallet —
// without the declaration Cordis throws 'cannot get property "wallet"
// without inject'. ('synapse' stays undeclared: cid-decrypt degrades to
// a friendly error via optionalSynapse instead of dormancy.)
export const inject = ['tools', 'wallet'] as const

/** Plugin configuration — public endpoints + wallet name only. No secrets. */
export interface Config {
  /** Configured `dsh-wallet` wallet name that signs gate requests. Required. */
  readonly wallet: string
  /** Haven-AOL backend canister id (default: mainnet). */
  readonly canisterId?: string
  /** ICP host for the anonymous agent. */
  readonly icpHost?: string
  /** Fetch the IC root key (local replica / testnets only — never mainnet). */
  readonly fetchRootKey?: boolean
  /** Default EIP-712 chain id for gate requests (per-call override wins). */
  readonly eip712ChainId?: number
  /** Default EIP-712 verifying contract (per-call override wins). */
  readonly eip712VerifyingContract?: string
  /**
   * Durable key file for epoch/vetKeys (e.g. `/data/haven-aol/keys.json`).
   * Unset keeps the memory-only behavior (keys cleared on restart).
   */
  readonly keyStorePath?: string
  /**
   * Durable receipt ledger for aol_attest_holding (e.g.
   * `/data/haven-aol/receipts.json`). Set → a minted receipt is never
   * re-minted for the same record; unset → memory-only within the process
   * (restarts can re-mint).
   */
  readonly receiptsPath?: string
}

export const Config: z<Config> = z.object({
  wallet: z.string().required(),
  canisterId: z.string().default('3gzy3-kaaaa-aaaan-q6y6q-cai'),
  icpHost: z.string().default('https://icp-api.io'),
  fetchRootKey: z.boolean().default(false),
  eip712ChainId: z.number(),
  eip712VerifyingContract: z.string(),
  keyStorePath: z.string(),
  receiptsPath: z.string(),
})

interface WalletSeam {
  address(name: string): Promise<string>
  /** Vault raw-digest sign (dsh-wallet sign-digest passthrough). Optional until the wallet chain supports it. */
  signDigest?(name: string, digestHex: string): Promise<{ address: string; signature: string } | string>
}

function requireWallet(ctx: Context): WalletSeam {
  const w = (ctx as unknown as { wallet?: WalletSeam }).wallet
  if (!w || typeof w.address !== 'function') {
    throw new Error('dsh-haven-aol: ctx.wallet missing — check cordis.patch.yml mount order')
  }
  return w
}

interface SynapseSeam {
  retrieve(cid: string, signal?: AbortSignal): Promise<Uint8Array>
}

function optionalSynapse(ctx: Context): SynapseSeam | undefined {
  // Undeclared-seam access throws in Cordis by design; absence must degrade
  // to the friendly cid-decrypt error, never to the inject exception.
  let s: SynapseSeam | undefined
  try {
    s = (ctx as unknown as { synapse?: SynapseSeam }).synapse
  } catch {
    return undefined
  }
  if (!s || typeof s.retrieve !== 'function') return undefined
  return s
}

function renderJsonWithNote(value: unknown, note: string): { type: 'text'; text: string }[] {
  return [
    { type: 'text', text: JSON.stringify(value, null, 2) },
    { type: 'text', text: note },
  ]
}

function renderGateInfoSummary(summary: GateSummary): string {
  if (summary.version === 1) {
    return `Gate v1 (per-file) on ${summary.chain}: requires >= ${summary.threshold} raw units of ${summary.tokenAddress} (cid ${summary.cid}). Next: check balances or call aol_decrypt with gateMetadataPath (preferred) or gateMetadataJson.`
  }
  if (summary.version === 3) {
    return `Gate v3 (epoch ${summary.epoch ?? '?'} corpus) on ${summary.chain}: requires >= ${summary.threshold} raw units of ${summary.tokenAddress}. Next: call aol_decrypt (one key fetch opens all files in this epoch bucket).`
  }
  if (summary.bondPinned === false) {
    return `Gate v4 (market-cap drip, epoch ${summary.epoch ?? '?'}) on ${summary.chain}: WARNING — oracle ${summary.oracleAddress ?? '(missing)'} is NOT the ${summary.chain} Bond contract; aol_market_cap and aol_decrypt will refuse (#InvalidOracle).`
  }
  return `Gate v4 (market-cap drip, epoch ${summary.epoch ?? '?'}) on ${summary.chain}: requires >= ${summary.threshold} raw units of ${summary.tokenAddress} AND market cap >= ${summary.marketCapTarget ?? '?'} whole reserve units (Bond oracle verified). Next: check live unlock progress with aol_market_cap before calling aol_decrypt.`
}

function renderEpochSummary(info: { epoch: number; epochLengthSeconds: number; nextRolloverUnix: number }): string {
  const rolloverIso = new Date(info.nextRolloverUnix * 1000).toISOString()
  const remainingSec = Math.max(0, info.nextRolloverUnix - Math.floor(Date.now() / 1000))
  const days = Math.floor(remainingSec / 86_400)
  const hours = Math.floor((remainingSec % 86_400) / 3_600)
  const countdown = days > 0 ? `${days}d ${hours}h` : `${hours}h`
  return `Current Haven-AOL epoch is ${info.epoch} (30-day window; rolls over ${rolloverIso}, in ~${countdown}). Next: omit epoch in aol_seal to use this window, or pass ${info.epoch} explicitly.`
}

function renderMarketCapSummary(
  args: { chain?: string; tokenAddress?: string },
  value: { capReserveUnits: string; bondPinned: boolean },
): string {
  const target = args.chain && args.tokenAddress ? ` for ${args.tokenAddress} on ${args.chain}` : ''
  return `Live v4 market cap${target}: ${value.capReserveUnits} whole reserve units (Bond oracle verified, 300s canister cache). Next: compare against gate.marketCapTarget from aol_gate_info; if ${value.capReserveUnits} >= target, call aol_decrypt.`
}

function renderAttestSummary(receipt: HavenSingleAttestation): string {
  return `Attested holding on ${receipt.chain} (${receipt.tokenAddress}): balance ${receipt.balanceAtCheck} >= ${receipt.threshold} bound to sha256_ct ${receipt.cidHash}. Next: attach this JSON object as payload.attn in arkiv_create_entity for this exact record (never reuse across different cidHash records).`
}

async function readLocalBytes(path: string, tool: string, label: string): Promise<Uint8Array> {
  try {
    return await readFile(path)
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code ?? 'IO_ERROR'
    throw new Error(`dsh-haven-aol: ${tool} cannot read ${label} at ${JSON.stringify(path)} (${code}) — verify the file path exists`, { cause: error })
  }
}

/**
 * Provide `ctx.aol` and register the four tools.
 * @param ctx - Plugin context.
 * @param config - Validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  // TEST-ONLY: raw-key EIP-712 digest signer. Never set in production —
  // production signing must come from a vault-backed signDigest.
  const testKey = (globalThis.process?.env?.HAVEN_AOL_TEST_PRIVATE_KEY ?? '').trim()
  let testSignGate: SignGate | undefined
  if (testKey) {
    console.warn('[dsh-haven-aol] TEST-ONLY HAVEN_AOL_TEST_PRIVATE_KEY set — raw digest signing enabled')
    testSignGate = signGateFromTestKey(testKey)
  }
  const aol = new AolRuntime({
    canisterId: config.canisterId ?? '3gzy3-kaaaa-aaaan-q6y6q-cai',
    icpHost: config.icpHost ?? 'https://icp-api.io',
    fetchRootKey: config.fetchRootKey ?? false,
    ...(config.eip712ChainId !== undefined ? { eip712ChainId: BigInt(config.eip712ChainId) } : {}),
    ...(config.eip712VerifyingContract !== undefined ? { eip712VerifyingContract: config.eip712VerifyingContract } : {}),
    ...(config.keyStorePath !== undefined ? { keyStorePath: config.keyStorePath } : {}),
    ...(config.receiptsPath !== undefined ? { receiptsPath: config.receiptsPath } : {}),
    ...(testSignGate ? { signGate: testSignGate } : {}),
    // signGate stays unset otherwise: gate signing is fail-loud until a
    // vault signDigest (or the TEST-ONLY key above) is available.
  })
  const baseOpts = {
    canisterId: config.canisterId ?? '3gzy3-kaaaa-aaaan-q6y6q-cai',
    icpHost: config.icpHost ?? 'https://icp-api.io',
    fetchRootKey: config.fetchRootKey ?? false,
    ...(config.eip712ChainId !== undefined ? { eip712ChainId: BigInt(config.eip712ChainId) } : {}),
    ...(config.eip712VerifyingContract !== undefined ? { eip712VerifyingContract: config.eip712VerifyingContract } : {}),
    ...(config.keyStorePath !== undefined ? { keyStorePath: config.keyStorePath } : {}),
    ...(config.receiptsPath !== undefined ? { receiptsPath: config.receiptsPath } : {}),
  }
  /** Per-call runtime: vault signDigest first, TEST-ONLY key fallback, else fail-loud. */
  function runtimeForCall(wallet: WalletSeam): AolRuntime {
    if (typeof wallet.signDigest === 'function') {
      const signGate: SignGate = async (digestHex) => {
        const res = await wallet.signDigest!(config.wallet, digestHex)
        const sig = typeof res === 'string' ? res : res.signature
        return sig as `0x${string}`
      }
      return new AolRuntime({ ...baseOpts, signGate })
    }
    return aol
  }
  ctx.provide('aol', aol)

  const signalOf = (exec: unknown): AbortSignal | undefined =>
    (exec as { signal?: AbortSignal } | undefined)?.signal

  /**
   * Exactly one of inline JSON or a sidecar path. The metadata is
   * byte-load-bearing (tokenAddress case feeds the case-sensitive
   * derivation preimage), so callers holding a sidecar file must pass
   * the path and never retype the JSON — a one-character case drift
   * derives a different vetKey and the IBE open fails although the
   * gate terms all read correct.
   */
  const gateMetadataFromArgs = async (
    args: { gateMetadataJson?: string; gateMetadataPath?: string }, tool: string,
  ): Promise<string> => {
    const inline = args.gateMetadataJson !== undefined && args.gateMetadataJson !== ''
    const fromPath = args.gateMetadataPath !== undefined && args.gateMetadataPath !== ''
    if (inline === fromPath) {
      throw new Error(`dsh-haven-aol: ${tool} needs exactly one of gateMetadataJson or gateMetadataPath`)
    }
    if (fromPath) {
      try {
        return await readFile(args.gateMetadataPath as string, 'utf8')
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException)?.code ?? 'IO_ERROR'
        throw new Error(
          `dsh-haven-aol: ${tool} cannot read gate sidecar at ${JSON.stringify(args.gateMetadataPath)} (${code}) — verify gateMetadataPath or pass gateMetadataJson`,
          { cause: error },
        )
      }
    }
    return args.gateMetadataJson as string
  }

  // ── aol_gate_info (read, pure) ────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'aol_gate_info',
    description:
      'Inspect Haven-AOL gate metadata (v1/v3/v4) offline with zero network calls. '
      + 'Pass gateMetadataPath (preferred for .gate.json sidecars — byte-exact, avoids case drift) or gateMetadataJson. '
      + 'Returns version, cid, chain, tokenAddress, threshold, epoch (v3/v4), and marketCapTarget/oracleAddress/bondPinned (v4). '
      + 'Next: for v4 gates verify live unlock with aol_market_cap (refuse if bondPinned is false), then unlock with aol_decrypt.',
    parameters: {
      gateMetadataJson: { type: 'string', description: 'Inline gate metadata JSON string. Pass exactly one of gateMetadataJson or gateMetadataPath.' },
      gateMetadataPath: { type: 'string', description: 'Path to a .gate.json sidecar file (preferred — byte-exact, preserves tokenAddress casing). Pass exactly one of gateMetadataJson or gateMetadataPath.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true } as never,
      render: (_a, v) => renderJsonWithNote(v, renderGateInfoSummary(v as GateSummary)) as never,
    },
    execute: async (args: { gateMetadataJson?: string; gateMetadataPath?: string }): Promise<unknown> => {
      const summary = aol.gateInfo(await gateMetadataFromArgs(args, 'aol_gate_info'))
      ctx.emit('catalog/upsert', {
        cid: summary.cid,
        gate: 'aol',
        token: summary.tokenAddress,
        chain: summary.chain,
        threshold: summary.threshold,
      })
      return summary
    },
    presentCall: () => ({ card: 'generic', title: 'Haven-AOL gate info', kind: 'read' }),
  })))

  // ── aol_epoch (read, pure) ────────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'aol_epoch',
    description:
      'Read the current Haven-AOL 30-day epoch and next rollover timestamp offline (advisory — the canister enforces epochs authoritatively). '
      + 'Takes no arguments; returns { epoch, epochLengthSeconds, nextRolloverUnix }. '
      + 'Next: use this epoch when sealing v3/v4 releases with aol_seal or interpreting a gate from aol_gate_info.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true } as never,
      render: (_a, v) => renderJsonWithNote(v, renderEpochSummary(v as { epoch: number; epochLengthSeconds: number; nextRolloverUnix: number })) as never,
    },
    execute: async (): Promise<unknown> => aol.epoch(),
    presentCall: () => ({ card: 'generic', title: 'Haven-AOL epoch', kind: 'read' }),
  })))

  // ── aol_market_cap (read, canister diagnostic) ────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'aol_market_cap',
    description:
      'Check live v4 market cap in whole reserve units (whole ETH for native-reserve Bond tokens; 300s canister cache) before attempting a v4 decrypt. '
      + 'Pass chain, tokenAddress (0x…), and oracleAddress (must be that chain\'s Bond contract — fails closed client-side otherwise). '
      + 'Returns { capReserveUnits, bondPinned }. '
      + 'Next: compare capReserveUnits against gate.marketCapTarget from aol_gate_info; when reached, call aol_decrypt.',
    parameters: {
      chain: { type: 'string', required: true, description: 'SDK chain name: EthMainnet, BaseMainnet, ArbitrumOne, OptimismMainnet, or EthSepolia.' },
      tokenAddress: { type: 'string', required: true, description: 'Gate token contract address (0x + 40 hex).' },
      oracleAddress: { type: 'string', required: true, description: 'Chain Bond contract address (0x… from aol_gate_info; non-Bond addresses are rejected).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true } as never,
      render: (a, v) => renderJsonWithNote(v, renderMarketCapSummary(a as { chain?: string; tokenAddress?: string }, v as { capReserveUnits: string; bondPinned: boolean })) as never,
    },
    execute: async (args: { chain: string; tokenAddress: string; oracleAddress: string }): Promise<unknown> =>
      aol.marketCap(args.chain as Chain, args.tokenAddress, args.oracleAddress),
    presentCall: args => ({ card: 'generic', title: `Haven-AOL market cap ${args.tokenAddress}`, kind: 'read' }),
  })))

  // ── aol_decrypt (execute) ─────────────────────────────────────────
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'aol_decrypt',
    description:
      'Decrypt a Haven-AOL token-gated file (v1/v3/v4 auto-dispatched from gate metadata) to a local outputPath. '
      + 'Pass exactly one of path or cid (fetches via ctx.synapse), exactly one of gateMetadataPath (preferred — byte-exact) or gateMetadataJson, and outputPath. '
      + 'Returns { outputPath, bytes, version, keyRef?, keySidecarPath? } — raw keys never enter tool output. '
      + 'Call aol_gate_info (and aol_market_cap for v4) first; denials (InsufficientBalance, MarketCapNotReached, InvalidSignature) surface as errors.',
    parameters: {
      path: { type: 'string', description: 'Local sealed file path. Pass exactly one of path or cid.' },
      cid: { type: 'string', description: 'Filecoin CID to fetch via ctx.synapse first. Pass exactly one of path or cid.' },
      gateMetadataJson: { type: 'string', description: 'Inline gate metadata JSON. Pass exactly one of gateMetadataJson or gateMetadataPath.' },
      gateMetadataPath: { type: 'string', description: 'Path to .gate.json sidecar (preferred over retyping JSON). Pass exactly one of gateMetadataJson or gateMetadataPath.' },
      outputPath: { type: 'string', required: true, description: 'Destination path where decrypted plaintext bytes will be written.' },
      eip712ChainId: { type: 'number', description: 'Optional EIP-712 domain chain id override (defaults to config, then gate chain).' },
      eip712VerifyingContract: { type: 'string', description: 'Optional EIP-712 verifying contract override (defaults to config, then zero address).' },
      nonce: { type: 'string', description: 'Optional single-use nonce override (omit to generate a fresh random 256-bit nonce).' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          outputPath: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
          version: { type: 'number', required: true },
          keyRef: { type: 'string' },
          keySidecarPath: { type: 'string' },
        },
      } as never,
      render: (_a, v) => {
        const res = v as { bytes: number; outputPath: string; version: number; keyRef?: string; keySidecarPath?: string }
        const keyNote = res.keyRef ? ` (keyRef ${res.keyRef}, sidecar ${res.keySidecarPath})` : ''
        return [{ type: 'text', text: `decrypted ${res.bytes} bytes → ${res.outputPath} (v${res.version} gate)${keyNote}` }] as never
      },
    },
    execute: async (args: {
      path?: string; cid?: string; gateMetadataJson?: string; gateMetadataPath?: string; outputPath: string
      eip712ChainId?: number; eip712VerifyingContract?: string; nonce?: string
    }, exec): Promise<{ outputPath: string; bytes: number; version: 1 | 3 | 4; keyRef?: string; keySidecarPath?: string }> => {
      if ((args.path === undefined) === (args.cid === undefined)) {
        throw new Error('dsh-haven-aol: aol_decrypt requires exactly one of path or cid')
      }
      if (typeof args.outputPath !== 'string' || args.outputPath.trim() === '') {
        throw new Error('dsh-haven-aol: aol_decrypt requires a non-empty outputPath')
      }
      const gateMetadataJson = await gateMetadataFromArgs(args, 'aol_decrypt')
      const wallet = requireWallet(ctx)
      const evmAddress = await wallet.address(config.wallet)
      const rt = runtimeForCall(wallet)
      let encrypted: Uint8Array
      if (args.path !== undefined) {
        encrypted = await readLocalBytes(args.path, 'aol_decrypt', 'encrypted file')
      } else {
        const synapse = optionalSynapse(ctx)
        if (!synapse) {
          throw new Error('dsh-haven-aol: cid given but ctx.synapse is not mounted — install dsh-storage-synapse or pass path')
        }
        encrypted = await synapse.retrieve(args.cid as string, signalOf(exec))
      }
      const summary = aol.gateInfo(gateMetadataJson)
      const common = {
        evmAddress,
        gateMetadataJson,
        encryptedFileBytes: encrypted,
        ...(args.eip712ChainId !== undefined ? { eip712ChainId: BigInt(args.eip712ChainId) } : {}),
        ...(args.eip712VerifyingContract !== undefined ? { eip712VerifyingContract: args.eip712VerifyingContract } : {}),
        ...(args.nonce !== undefined ? { nonce: BigInt(args.nonce) } : {}),
      }
      let plaintext: Uint8Array
      if (summary.version === 1) plaintext = await rt.decryptV1(common as never)
      else if (summary.version === 3) plaintext = await rt.decryptV3(common as never)
      else plaintext = await rt.decryptV4(common as never)
      await writeFile(args.outputPath, plaintext)
      // A recovered KEK gets the same 0600 sidecar custody as a sealed one.
      let keyRef: string | undefined
      let keySidecarPath: string | undefined
      if (rt.lastRecoveredKey) {
        keySidecarPath = `${args.outputPath}.key.json`
        keyRef = await writeKeySidecar(keySidecarPath, {
          v: 1, kekB64: rt.lastRecoveredKey.kekB64, kidB64: rt.lastRecoveredKey.kidB64,
          gateVersion: rt.lastRecoveredKey.gateVersion,
          ...(rt.lastRecoveredKey.epoch !== undefined ? { epoch: rt.lastRecoveredKey.epoch } : {}),
          keySha256: rt.lastRecoveredKey.keySha256, entityKey: null,
        })
      }
      const event: AolDecryptedEvent = {
        version: summary.version, cid: summary.cid, outputPath: args.outputPath, bytes: plaintext.length,
      }
      ctx.emit('aol/decrypted', event as never)
      return { outputPath: args.outputPath, bytes: plaintext.length, version: summary.version, ...(keyRef ? { keyRef, keySidecarPath } : {}) }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Haven-AOL decrypt ${args.path !== undefined ? basename(args.path) : args.cid ?? ''}`,
      kind: 'execute',
    }),
  })))

  // ── aol_seal (execute, local + one free DPK query) ───────────────────
  // No wallet, no signature: sealing wraps an AES key locally under the
  // canister's verification key (v3 shares one key per epoch bucket;
  // v1/v4 mint per seal; IVs are fresh per seal in all versions). Not
  // exactly-once guarded on purpose: every seal's bytes are unique, so
  // a repeat seals a *different* valid pair rather than replaying —
  // downstream (pin, catalog) always consumes the latest result.
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'aol_seal',
    description:
      'Encrypt a local file under a Haven-AOL token gate (v1 per-file, v3 epoch corpus, v4 market-cap drip). '
      + 'Pass path, outputPath, version (1|3|4), chain, tokenAddress (0x…), and threshold (> 0 raw token units; free content ships clear via fcid, never sealed), plus marketCapTarget and chain Bond oracleAddress for v4. '
      + 'Writes sealed bytes to outputPath, durable gate JSON to <outputPath>.gate.json, and a 0600 key sidecar to <outputPath>.key.json; returns paths, byte count, gateMetadataJson, keySha256, and keyRef. '
      + 'Next: pin outputPath with synapse_pin, optionally mint payload.attn with aol_attest_holding after pinning, and catalog on Arkiv with arkiv_create_entity (pass gateMetadataPath, never retype gate JSON).',
    parameters: {
      path: { type: 'string', required: true, description: 'Local plaintext file to encrypt.' },
      outputPath: { type: 'string', required: true, description: 'Destination path for sealed bytes (also writes <outputPath>.gate.json and <outputPath>.key.json).' },
      version: { type: 'number', required: true, description: 'Gate version: 1 (per-file), 3 (30-day epoch corpus), or 4 (market-cap drip).' },
      chain: { type: 'string', required: true, description: 'SDK chain name: EthMainnet, BaseMainnet, ArbitrumOne, OptimismMainnet, or EthSepolia.' },
      tokenAddress: { type: 'string', required: true, description: 'Gate token contract address (0x + 40 hex).' },
      threshold: { type: 'string', required: true, description: 'Minimum holding in raw smallest token units (> 0 integer string, e.g. 6-decimal USDC: "10000" = 0.01, "1000000" = 1). Free content ships clear, never sealed.' },
      cid: { type: 'string', description: 'Optional gate CID binding (default: sha256:<plaintext-hex> for pre-upload seals).' },
      epoch: { type: 'number', description: 'Optional v3/v4 epoch number (default: current from aol_epoch).' },
      marketCapTarget: { type: 'string', description: 'Required for v4: unlock rung in whole reserve units (integer string).' },
      oracleAddress: { type: 'string', description: 'Required for v4: must be the chain Bond contract address.' },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: {
          outputPath: { type: 'string', required: true },
          bytes: { type: 'number', required: true },
          version: { type: 'number', required: true },
          gateMetadataJson: { type: 'string', required: true },
          gateMetadataPath: { type: 'string', required: true },
          keySha256: { type: 'string', required: true },
          keyRef: { type: 'string', required: true },
          keySidecarPath: { type: 'string', required: true },
        },
      } as never,
      render: (_a, v) => {
        const res = v as { bytes: number; outputPath: string; version: number; gateMetadataPath: string; keyRef: string }
        return [{
          type: 'text',
          text: `sealed ${res.bytes} bytes → ${res.outputPath} (v${res.version}, gate ${res.gateMetadataPath}, keyRef ${res.keyRef})\nNext: pin ${res.outputPath} with synapse_pin, then catalog with arkiv_create_entity (pass ${res.gateMetadataPath} by path, never retype gate JSON).`,
        }] as never
      },
    },
    isConcurrencySafe: () => true,
    execute: async (args: {
      path: string; outputPath: string; version: number; chain: string; tokenAddress: string
      threshold: string; cid?: string; epoch?: number; marketCapTarget?: string; oracleAddress?: string
    }): Promise<{ outputPath: string; bytes: number; version: 1 | 3 | 4; gateMetadataJson: string; gateMetadataPath: string; keySha256: string; keyRef: string; keySidecarPath: string }> => {
      if (args.version !== 1 && args.version !== 3 && args.version !== 4) {
        throw new Error(`dsh-haven-aol: unsupported seal version ${String(args.version)} (want 1, 3, or 4)`)
      }
      if (typeof args.outputPath !== 'string' || args.outputPath.trim() === '') {
        throw new Error('dsh-haven-aol: aol_seal requires a non-empty outputPath')
      }
      let threshold: bigint
      try {
        threshold = BigInt((args.threshold ?? '').trim())
      } catch {
        throw new Error('dsh-haven-aol: threshold must be a raw-integer string (smallest token units)')
      }
      if (args.epoch !== undefined && (!Number.isInteger(args.epoch) || args.epoch < 0)) {
        throw new Error('dsh-haven-aol: epoch must be a non-negative integer')
      }
      let marketCapTarget: bigint | undefined
      if (args.marketCapTarget !== undefined) {
        try {
          marketCapTarget = BigInt(args.marketCapTarget.trim())
        } catch {
          throw new Error('dsh-haven-aol: marketCapTarget must be a raw-integer string (whole reserve units)')
        }
        if (marketCapTarget < 0n) throw new Error('dsh-haven-aol: marketCapTarget must be a non-negative integer')
      }
      const plaintext = await readLocalBytes(args.path, 'aol_seal', 'input file')
      const cid = args.cid !== undefined && args.cid !== ''
        ? args.cid
        : `sha256:${createHash('sha256').update(plaintext).digest('hex')}`
      const sealed = await aol.seal({
        version: args.version,
        cid,
        chain: args.chain as Chain,
        tokenAddress: args.tokenAddress,
        threshold,
        ...(args.epoch !== undefined ? { epoch: args.epoch } : {}),
        ...(marketCapTarget !== undefined ? { marketCapTarget } : {}),
        ...(args.oracleAddress !== undefined ? { oracleAddress: args.oracleAddress } : {}),
        plaintext,
      })
      await writeFile(args.outputPath, sealed.sealedBytes)
      // Durable twin: the gate JSON is load-bearing for verify/decrypt/catalog,
      // and in-turn results die on restart — the sidecar must not.
      const gateMetadataPath = `${args.outputPath}.gate.json`
      await writeFile(gateMetadataPath, sealed.gateMetadataJson, 'utf8')
      // Key sidecar (0600): the only place the KEK leaves the process. The
      // tool returns its reference, never the key itself.
      const keySidecarPath = `${args.outputPath}.key.json`
      const keySidecar: KeySidecar = {
        v: 1, kekB64: sealed.kekB64, kidB64: sealed.kidB64, gateVersion: sealed.version,
        ...(args.epoch !== undefined ? { epoch: args.epoch } : {}),
        chain: args.chain, tokenAddress: args.tokenAddress.toLowerCase(), threshold: threshold.toString(),
        keySha256: sealed.keySha256,
        sealedSha256: createHash('sha256').update(sealed.sealedBytes).digest('hex'),
        entityKey: null,
      }
      const keyRef = await writeKeySidecar(keySidecarPath, keySidecar)
      const event: AolSealedEvent = {
        version: sealed.version, cid, outputPath: args.outputPath, bytes: sealed.sealedBytes.length,
        keySha256: sealed.keySha256,
      }
      ctx.emit('aol/sealed', event as never)
      return {
        outputPath: args.outputPath,
        bytes: sealed.sealedBytes.length,
        version: sealed.version,
        gateMetadataJson: sealed.gateMetadataJson,
        gateMetadataPath,
        keySha256: sealed.keySha256,
        keyRef,
        keySidecarPath,
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Haven-AOL seal ${basename(args.path ?? '')} (v${args.version ?? '?'})`,
      kind: 'execute',
    }),
  })))

  // ── aol_attest_holding (execute, one signature + one canister call) ────
  // Mints the canister-signed holding attestation media records carry as
  // `payload.attn` (haven-cli single shape, bound to the record sha256_ct).
  // The canister checks balanceOf on the gate chain itself: denials
  // (InsufficientBalance, InvalidSignature, NonceAlreadyUsed) surface as
  // tool errors. Nonce is fresh per call — replays are rejected, so one
  // call attests exactly one record.
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'aol_attest_holding',
    description:
      'Mint a canister-signed holding attestation (`payload.attn`) for one media record AFTER pinning. '
      + 'Pass chain, tokenAddress (0x…), threshold (> 0 raw units matching the gate), and cidHash (64-hex sha256_ct of the pinned root locator — never mint before pinning). '
      + 'Returns { evmAddress, chain, tokenAddress, threshold, balanceAtCheck, cidHash, timestamp, signature }; identical bindings replay without re-minting. '
      + 'Next: embed the returned object as payload.attn in arkiv_create_entity for this exact record (never reuse across different cidHash records).',
    parameters: {
      chain: { type: 'string', required: true, description: 'SDK chain name: EthMainnet, EthSepolia, ArbitrumOne, BaseMainnet, or OptimismMainnet.' },
      tokenAddress: { type: 'string', required: true, description: 'Gate token contract address (0x + 40 hex).' },
      threshold: { type: 'string', required: true, description: 'Minimum holding in raw smallest token units (> 0 integer string matching the gate threshold).' },
      cidHash: { type: 'string', required: true, description: '64 hex chars (no 0x): the record sha256_ct (sha256 of the pinned root locator string).' },
      eip712ChainId: { type: 'number', description: 'Optional EIP-712 domain chain id override (defaults to config, then gate chain).' },
      eip712VerifyingContract: { type: 'string', description: 'Optional EIP-712 verifying contract override (defaults to config, then zero address).' },
      nonce: { type: 'string', description: 'Optional decimal nonce override (omit to generate a fresh single-use nonce).' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true } as never,
      render: (_a, v) => renderJsonWithNote(v, renderAttestSummary(v as HavenSingleAttestation)) as never,
    },
    execute: async (args: {
      chain: string; tokenAddress: string; threshold: string; cidHash: string
      eip712ChainId?: number; eip712VerifyingContract?: string; nonce?: string
    }): Promise<unknown> => {
      let threshold: bigint
      try {
        threshold = BigInt((args.threshold ?? '').trim())
      } catch {
        throw new Error('dsh-haven-aol: threshold must be a raw-integer string (smallest token units)')
      }
      let nonce: bigint | undefined
      if (args.nonce !== undefined) {
        try {
          nonce = BigInt(args.nonce.trim())
        } catch {
          throw new Error('dsh-haven-aol: nonce must be a decimal integer string')
        }
        if (nonce < 0n) throw new Error('dsh-haven-aol: nonce must be non-negative')
      }
      const wallet = requireWallet(ctx)
      const evmAddress = await wallet.address(config.wallet)
      const rt = runtimeForCall(wallet)
      return rt.attestHolding({
        evmAddress,
        chain: args.chain as Chain,
        tokenAddress: args.tokenAddress,
        threshold,
        cidHash: args.cidHash,
        ...(nonce !== undefined ? { nonce } : {}),
        ...(args.eip712ChainId !== undefined ? { eip712ChainId: BigInt(args.eip712ChainId) } : {}),
        ...(args.eip712VerifyingContract !== undefined ? { eip712VerifyingContract: args.eip712VerifyingContract } : {}),
      })
    },
    presentCall: args => ({
      card: 'generic',
      title: `Haven-AOL attest ${args.tokenAddress ?? ''}`,
      kind: 'execute',
    }),
  })))
}
