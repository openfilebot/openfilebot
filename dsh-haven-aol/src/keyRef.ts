/**
 * Key sidecars for the haven-player: the one reference the player uses to
 * reach a KEK without the key ever passing through a tool argument, a tool
 * result, or the model.
 *
 * On seal (and on a decrypt that recovers a KEK) the tool writes
 * `<outputPath>.key.json`, mode 0600, holding the literal KEK. The tool
 * returns only `keyRef` (an opaque commitment-derived id) and the sidecar
 * path. `resolveKeyRef` is the single resolution path: it recomputes the
 * keyRef from the sidecar bytes and refuses a mismatch, so a swapped or
 * edited sidecar fails closed instead of decrypting with the wrong key.
 *
 * @module dsh-haven-aol/keyRef
 */

import { createHash } from 'node:crypto'
import { chmod, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface KeySidecar {
  v: 1
  /** Base64 of the 32-byte KEK (the VetKD-derived AES key that wraps each file CEK). */
  kekB64: string
  /** Base64 of the 16-byte FEE recipient kid for this gate. */
  kidB64: string
  gateVersion: 1 | 3 | 4
  epoch?: number
  chain?: string
  tokenAddress?: string
  threshold?: string
  /** Hex SHA-256 of the KEK: the public commitment already returned by aol_seal. */
  keySha256: string
  /** Hex SHA-256 of the sealed bytes this sidecar was written for, when known. */
  sealedSha256?: string
  entityKey: string | null
}

/** Opaque reference for one KEK: `kref_` + first 24 hex of sha256(kek ‖ kid). */
export function keyRefFor(kek: Uint8Array, kid: Uint8Array): string {
  const hash = createHash('sha256')
  hash.update(kek)
  hash.update(kid)
  return `kref_${hash.digest('hex').slice(0, 24)}`
}

export function keyRefOfSidecar(sidecar: KeySidecar): string {
  return keyRefFor(Buffer.from(sidecar.kekB64, 'base64'), Buffer.from(sidecar.kidB64, 'base64'))
}

function assertSidecar(value: unknown): asserts value is KeySidecar {
  if (value === null || typeof value !== 'object') throw new Error('dsh-haven-aol: key sidecar is not an object')
  const s = value as Partial<KeySidecar>
  if (s.v !== 1) throw new Error('dsh-haven-aol: key sidecar version must be 1')
  if (typeof s.kekB64 !== 'string' || Buffer.from(s.kekB64, 'base64').length !== 32) {
    throw new Error('dsh-haven-aol: key sidecar kekB64 must be base64 of 32 bytes')
  }
  if (typeof s.kidB64 !== 'string' || Buffer.from(s.kidB64, 'base64').length !== 16) {
    throw new Error('dsh-haven-aol: key sidecar kidB64 must be base64 of 16 bytes')
  }
  if (s.gateVersion !== 1 && s.gateVersion !== 3 && s.gateVersion !== 4) {
    throw new Error('dsh-haven-aol: key sidecar gateVersion must be 1, 3 or 4')
  }
  if (typeof s.keySha256 !== 'string' || !/^[0-9a-f]{64}$/.test(s.keySha256)) {
    throw new Error('dsh-haven-aol: key sidecar keySha256 must be 64 lowercase hex chars')
  }
  const kekSha = createHash('sha256').update(Buffer.from(s.kekB64, 'base64')).digest('hex')
  if (kekSha !== s.keySha256) throw new Error('dsh-haven-aol: key sidecar keySha256 does not match kekB64')
}

/** Write a sidecar atomically at 0600. Returns its keyRef. */
export async function writeKeySidecar(path: string, sidecar: KeySidecar): Promise<string> {
  assertSidecar(sidecar)
  const tmp = join(dirname(path), `.key.${Date.now()}.${Math.floor(Math.random() * 1e9)}.tmp`)
  await writeFile(tmp, `${JSON.stringify(sidecar, null, 2)}\n`, { mode: 0o600 })
  await rename(tmp, path)
  await chmod(path, 0o600)
  return keyRefOfSidecar(sidecar)
}

/** Read and validate a sidecar. Throws on any malformed or mismatched field. */
export async function readKeySidecar(path: string): Promise<KeySidecar> {
  const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
  assertSidecar(parsed)
  return parsed
}

/**
 * The single resolution path the player uses: read the sidecar at
 * `sidecarPath`, recompute its keyRef, and refuse when the caller's
 * `keyRef` does not match. Returns the key material for in-memory use only.
 */
export async function resolveKeyRef(keyRef: string, sidecarPath: string): Promise<KeySidecar & { keyRef: string }> {
  const sidecar = await readKeySidecar(sidecarPath)
  const actual = keyRefOfSidecar(sidecar)
  if (actual !== keyRef) {
    throw new Error(`dsh-haven-aol: keyRef mismatch for ${sidecarPath} (sidecar holds a different key)`)
  }
  return { ...sidecar, keyRef: actual }
}
