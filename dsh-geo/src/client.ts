/**
 * Geo SDK client factory, per-operation credential binding, and wallet-gated
 * x402 USDC payment bridge for DeepSeek Harness.
 *
 * Uses `@geoprotocol/geo-sdk`'s lightweight modular subpaths (`/relay`,
 * `/edit`, `/identity`, `/x402`, `/geoql`, `/gql`, `/types`) so importing
 * `dsh-geo` never pulls smart-account / bundler dependencies at load time.
 *
 * Custody & credential hygiene:
 * - `tokenRef` is a `ctx.credentials` reference (e.g. `GEO_AGENT_TOKEN`),
 *   validated at plugin load so raw `geo_agt_...` tokens cannot appear in
 *   configuration. It is resolved per HTTP request and never cached; when
 *   unset or unconfigured, public Geo reads still work anonymously.
 * - Optional x402 Base Mainnet USDC auto-topups sign EIP-3009
 *   `TransferWithAuthorization` digests per operation through
 *   `ctx.wallet.signDigest` (`createX402PaymentHandler`), bounded by a hard
 *   per-payment USD cap (`x402MaxUsd`, disabled by default).
 *
 * @module dsh-geo/client
 */

import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { createEdit, GeoEditBuilder, GeoEntityBuilder } from '@geoprotocol/geo-sdk/edit'
import { buildEntityCardGeoql, decodeEntityCardGeoqlPages } from '@geoprotocol/geo-sdk/geoql'
import { buildEntityGql, buildRowsGql, parseOrderSpec, parseWhereRules } from '@geoprotocol/geo-sdk/gql'
import {
  DEFAULT_RELAY_URL,
  entityId,
  GEO,
  geoRef,
  isValidHexId,
  normalizeHexId,
  ONTOLOGY_SPACE_ID,
  randomUuidHex,
  SYS,
} from '@geoprotocol/geo-sdk/identity'
import {
  createGeoClient,
  type GeoClient,
  GeoNotModifiedError,
  GeoPaymentRequiredError,
  GeoQueryRefusalError,
  GeoRelayError,
  isGeoNotModified,
  isGeoQueryRefusal,
  verifyGeoWebhookSignature,
} from '@geoprotocol/geo-sdk/relay'
import type {
  GeoBranch,
  GeoClientOptions,
  GeoDiffResult,
  GeoEditEntitySpec,
  GeoEditExtensionValue,
  GeoEditQualifierSpec,
  GeoEditStatementSpec,
  GeoEditV1,
  GeoEditValueInput,
  GeoEditValueType,
  GeoGqlParamScalar,
  GeoPaymentHandler,
  GeoPropertySchema,
  GeoProposal,
  GeoRateLimitInfo,
  GeoReadScope,
  GeoSpaceSchema,
  GeoTypeSchema,
} from '@geoprotocol/geo-sdk/types'
import {
  BASE_MAINNET_CAIP2,
  BASE_MAINNET_CHAIN_ID,
  BASE_MAINNET_USDC,
  buildEip3009TypedData,
  createX402PaymentHandler,
  type Eip3009TypedData,
  encodeX402PaymentSignature,
} from '@geoprotocol/geo-sdk/x402'

export {
  BASE_MAINNET_CAIP2,
  BASE_MAINNET_CHAIN_ID,
  BASE_MAINNET_USDC,
  buildEip3009TypedData,
  buildEntityCardGeoql,
  buildEntityGql,
  buildRowsGql,
  createEdit,
  createGeoClient,
  createX402PaymentHandler,
  decodeEntityCardGeoqlPages,
  DEFAULT_RELAY_URL,
  encodeX402PaymentSignature,
  entityId,
  GEO,
  GeoEditBuilder,
  GeoEntityBuilder,
  GeoNotModifiedError,
  GeoPaymentRequiredError,
  GeoQueryRefusalError,
  GeoRelayError,
  geoRef,
  isGeoNotModified,
  isGeoQueryRefusal,
  isValidHexId,
  normalizeHexId,
  ONTOLOGY_SPACE_ID,
  parseOrderSpec,
  parseWhereRules,
  randomUuidHex,
  SYS,
  verifyGeoWebhookSignature,
}
export type {
  Eip3009TypedData,
  GeoBranch,
  GeoClient,
  GeoClientOptions,
  GeoDiffResult,
  GeoEditEntitySpec,
  GeoEditExtensionValue,
  GeoEditQualifierSpec,
  GeoEditStatementSpec,
  GeoEditV1,
  GeoEditValueInput,
  GeoEditValueType,
  GeoGqlParamScalar,
  GeoPaymentHandler,
  GeoPropertySchema,
  GeoProposal,
  GeoRateLimitInfo,
  GeoReadScope,
  GeoSpaceSchema,
  GeoTypeSchema,
}

/** Test & transport seams (never hold credentials). */
export const internals = {
  fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> => globalThis.fetch(input, init),
  bountiesUrl: 'https://geobrowser.io/bounties.json?status=available',
}

/** Minimal `ctx.credentials` seam shape. */
export interface CredentialsSeam {
  resolve: (ref: CredentialRef) => Promise<{ value: string } | undefined>
}

/** Minimal `ctx.wallet` seam shape (declared, not imported, to stay decoupled). */
export interface WalletSeam {
  address: (name: string) => Promise<string>
  signDigest?: (name: string, digestHex: string) => Promise<string | { address?: string; signature: string }>
}

/** Audit payload emitted when `dsh-geo` signs an x402 Base Mainnet USDC top-up. */
export interface GeoX402PaidEvent {
  readonly wallet: string
  readonly address: string
  readonly payTo: string
  readonly network: string
  readonly maxAmountRequired: string
  readonly maxUsdPerPayment: number
}

/**
 * Normalize a configured Geo Relay URL to the origin/base path `createGeoClient`
 * expects (`https://relay.geobrowser.io`). Strips legacy `/v1/mcp` or `/v1`
 * suffixes so existing pre-SDK configurations keep working without 404s.
 */
export function normalizeRelayUrl(raw?: string): string {
  const trimmed = (raw?.trim() || DEFAULT_RELAY_URL).replace(/\/+$/, '')
  const stripped = trimmed.replace(/\/v1(?:\/mcp)?$/i, '').replace(/\/+$/, '')
  return stripped || DEFAULT_RELAY_URL
}

function truncateRefForDiagnostics(value: string): string {
  return value.length <= 8 ? value : `${value.slice(0, 8)}… (${value.length} chars)`
}

/**
 * Validate `tokenRef` at plugin load. Rejects raw `geo_agt_...` tokens or JWTs
 * pasted directly into configuration without echoing the secret.
 */
export function validateTokenRef(tokenRef?: string): CredentialRef | undefined {
  if (tokenRef === undefined || tokenRef.trim() === '') return undefined
  const trimmed = tokenRef.trim()
  if (/^geo_agt_/i.test(trimmed) || /^eyJ[A-Za-z0-9_-]+\./.test(trimmed)) {
    throw new Error(
      `dsh-geo: tokenRef ${JSON.stringify(truncateRefForDiagnostics(trimmed))} looks like a raw bearer secret, not a credential reference. `
      + 'Configuration carries the NAME of a credential (e.g. "GEO_AGENT_TOKEN"), never a raw geo_agt_ key — '
      + 'store the token in your credential provider and reference its name here.',
    )
  }
  try {
    return credentialRef(trimmed)
  } catch (cause) {
    throw new Error(
      `dsh-geo: tokenRef ${JSON.stringify(truncateRefForDiagnostics(tokenRef))} is not a credential reference. `
      + 'Configuration carries the NAME of a credential (e.g. "GEO_AGENT_TOKEN"), never a raw geo_agt_ key — '
      + 'store the token in your credential provider and reference its name here.',
      { cause },
    )
  }
}

/** Scrub any accidental occurrence of a bearer secret from an error message. */
export function scrubSecret(message: string, secret?: string): string {
  if (!secret || secret.length < 6 || !message.includes(secret)) return message
  return message.split(secret).join('[REDACTED]')
}

/**
 * Sign an EIP-3009 `TransferWithAuthorization` typed-data payload through
 * `ctx.wallet.signDigest` (raw 32-byte EIP-712 digest, no EIP-191 prefix).
 * Verifies recovered signer parity before returning the signature.
 */
export async function signEip3009WithWallet(
  walletSeam: WalletSeam,
  walletName: string,
  expectedAddress: `0x${string}`,
  typedData: Eip3009TypedData,
): Promise<`0x${string}`> {
  if (typeof walletSeam.signDigest !== 'function') {
    throw new Error(
      'dsh-geo: ctx.wallet lacks signDigest (needs dsh-wallet-ethereum with raw digest signing) — '
      + 'cannot sign x402 EIP-3009 authorization',
    )
  }
  const { hashTypedData, recoverAddress } = await import('viem')
  const digest = hashTypedData({
    domain: {
      name: typedData.domain.name,
      version: typedData.domain.version,
      chainId: typedData.domain.chainId,
      verifyingContract: typedData.domain.verifyingContract,
    },
    types: typedData.types,
    primaryType: typedData.primaryType,
    message: {
      from: typedData.message.from,
      to: typedData.message.to,
      value: BigInt(typedData.message.value),
      validAfter: BigInt(typedData.message.validAfter),
      validBefore: BigInt(typedData.message.validBefore),
      nonce: typedData.message.nonce,
    },
  }) as `0x${string}`
  const res = await walletSeam.signDigest(walletName, digest)
  const signature = (typeof res === 'string' ? res : res.signature) as `0x${string}`
  if (/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    const recovered = await recoverAddress({ hash: digest, signature })
    if (recovered.toLowerCase() !== expectedAddress.toLowerCase()) {
      throw new Error(
        `dsh-geo: x402 EIP-3009 signature recovered ${recovered} instead of wallet ${expectedAddress}`,
      )
    }
  }
  return signature
}

export interface ManagedGeoClientOptions {
  readonly relayUrl?: string
  readonly timeoutMs?: number
  readonly tokenRef?: string
  readonly credentials?: CredentialsSeam
  readonly walletName?: string
  readonly wallet?: WalletSeam
  /** Optional x402 auto-topup ceiling in USD per 402 challenge (0 / undefined disables auto-pay). */
  readonly x402MaxUsd?: number
  readonly onX402Paid?: (event: GeoX402PaidEvent) => void
  readonly onRateLimit?: (info: GeoRateLimitInfo) => void
}

export interface ManagedGeoClient {
  readonly client: GeoClient
  readonly relayUrl: string
  /** Resolve the bearer token NOW (per operation); undefined when anonymous. */
  readonly resolveToken: () => Promise<string | undefined>
  /** Require a configured & resolved bearer token (used by write views). */
  readonly requireToken: () => Promise<string>
  /** Resolve the configured harness wallet's 0x address, if mounted. */
  readonly agentAddress: () => Promise<string | undefined>
  /** Latest `Geo-*` rate-limit / credit header snapshot observed from Relay. */
  readonly latestRateLimit: () => GeoRateLimitInfo | undefined
}

/**
 * Create a `GeoClient` wired to `ctx.credentials` (per-request bearer lookup,
 * anonymous fallback for public reads) and optional `ctx.wallet` x402 payments.
 */
export function createManagedGeoClient(opts: ManagedGeoClientOptions = {}): ManagedGeoClient {
  const validatedRef = validateTokenRef(opts.tokenRef)
  const relayUrl = normalizeRelayUrl(opts.relayUrl)
  const timeoutMs = opts.timeoutMs ?? 30_000
  let lastRateLimit: GeoRateLimitInfo | undefined

  const resolveToken = async (): Promise<string | undefined> => {
    if (validatedRef === undefined || opts.credentials === undefined) return undefined
    const resolved = await opts.credentials.resolve(validatedRef)
    const value = resolved?.value?.trim()
    return value ? value : undefined
  }

  const requireToken = async (): Promise<string> => {
    const token = await resolveToken()
    if (token === undefined) {
      const refLabel = opts.tokenRef?.trim() || 'GEO_AGENT_TOKEN'
      throw new Error(
        `dsh-geo: credential reference "${refLabel}" resolves to no value — `
        + 'mint a key at https://geobrowser.io/settings/agents and bind it in your credential provider '
        + '(public reads work anonymously, but private workspaces and write views require a token)',
      )
    }
    return token
  }

  const agentAddress = async (): Promise<string | undefined> => {
    if (!opts.walletName || typeof opts.wallet?.address !== 'function') return undefined
    return await opts.wallet.address(opts.walletName)
  }

  const maxUsd = opts.x402MaxUsd !== undefined && opts.x402MaxUsd > 0 ? opts.x402MaxUsd : 0
  const onPaymentRequired: GeoPaymentHandler | undefined =
    maxUsd > 0 && opts.walletName && opts.wallet
      ? async (challenge, context) => {
          const walletSeam = opts.wallet!
          const walletName = opts.walletName!
          const address = (await walletSeam.address(walletName)) as `0x${string}`
          const handler = createX402PaymentHandler({
            address,
            maxUsdPerPayment: maxUsd,
            signTypedData: async (typedData) => {
              const sig = await signEip3009WithWallet(walletSeam, walletName, address, typedData)
              opts.onX402Paid?.({
                wallet: walletName,
                address,
                payTo: typedData.message.to,
                network: BASE_MAINNET_CAIP2,
                maxAmountRequired: typedData.message.value,
                maxUsdPerPayment: maxUsd,
              })
              return sig
            },
          })
          return await handler(challenge, context)
        }
      : undefined

  const clientOptions: GeoClientOptions = {
    relayUrl,
    timeoutMs,
    auth: async () => (await resolveToken()) ?? null,
    fetch: ((input, init) => internals.fetch(input, init)) as typeof fetch,
    strictErrors: true,
    onRateLimit: (info) => {
      lastRateLimit = info
      opts.onRateLimit?.(info)
    },
    ...(onPaymentRequired ? { onPaymentRequired } : {}),
  }

  const client = createGeoClient(clientOptions)

  return {
    client,
    relayUrl,
    resolveToken,
    requireToken,
    agentAddress,
    latestRateLimit: () => lastRateLimit,
  }
}
