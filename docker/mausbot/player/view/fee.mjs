/**
 * Browser FEE (FRC-0120) scheme 2 decryption for the haven-player view.
 *
 * Wire format reproduced from `filecoin-encryption-envelope` (the same
 * library `dsh-haven-aol/src/seal.ts` seals with), not guessed:
 * - COSE_Encrypt Tag 96: [protected bstr, unprotected map, null,
 *   recipients: [[empty bstr, {1: -5 (A256KW), 4: kid}, wrapped CEK bstr]]]
 *   followed by detached ciphertext.
 * - Protected header: {1: -65793, 5: base nonce (7 B), -1: chunk size,
 *   -65789: plaintext length (when known)}.
 * - AAD per chunk: CBOR Enc_structure ["Encrypt", protectedBytes, h'']
 *   (RFC 9052 section 5.3, context for Tag 96).
 * - Per-chunk nonce: baseNonce (7) || chunkIndex (4, big-endian) || lastFlag (1).
 * - Each chunk is AES-256-GCM with a 16-byte tag appended.
 *
 * The golden-vector test (`../test/fee.test.mjs`) decrypts bytes sealed by
 * `encryptFileFee` with this exact module.
 */

const ALG_CHUNKED = -65793
const HEADER_ALG = 1
const HEADER_IV = 5
const HEADER_CHUNK_SIZE = -1
const HEADER_PLAINTEXT_LENGTH = -65789
const RECIPIENT_ALG = 1
const RECIPIENT_KID = 4
const TAG_SIZE = 16

/** Minimal CBOR decoder for the FEE profile: ints, bstr, text, arrays, maps, tags, null. */
export function cborDecodeFirst(bytes, offset = 0) {
  let pos = offset
  const readArg = (info) => {
    if (info < 24) return info
    if (info === 24) return bytes[pos++]
    if (info === 25) { const v = (bytes[pos] << 8) | bytes[pos + 1]; pos += 2; return v }
    if (info === 26) { const v = bytes[pos] * 2 ** 24 + (bytes[pos + 1] << 16) + (bytes[pos + 2] << 8) + bytes[pos + 3]; pos += 4; return v }
    if (info === 27) {
      let v = 0n
      for (let i = 0; i < 8; i++) v = (v << 8n) | BigInt(bytes[pos++])
      return v > BigInt(Number.MAX_SAFE_INTEGER) ? v : Number(v)
    }
    throw new Error(`fee: unsupported CBOR additional info ${info}`)
  }
  const decode = () => {
    const head = bytes[pos++]
    const major = head >> 5
    const info = head & 31
    if (major === 0) return readArg(info)
    if (major === 1) { const v = readArg(info); return typeof v === 'bigint' ? Number(-1n - v) : -1 - v }
    if (major === 2 || major === 3) {
      const len = readArg(info)
      const slice = bytes.subarray(pos, pos + len); pos += len
      return major === 2 ? new Uint8Array(slice) : new TextDecoder().decode(slice)
    }
    if (major === 4) { const len = readArg(info); const out = []; for (let i = 0; i < len; i++) out.push(decode()); return out }
    if (major === 5) { const len = readArg(info); const out = new Map(); for (let i = 0; i < len; i++) { const k = decode(); out.set(k, decode()) } return out }
    if (major === 6) { const tag = readArg(info); return { tag, value: decode() } }
    if (major === 7) {
      if (info === 22) return null
      if (info === 21) return true
      if (info === 20) return false
      throw new Error(`fee: unsupported CBOR simple value ${info}`)
    }
    throw new Error(`fee: unsupported CBOR major type ${major}`)
  }
  const value = decode()
  return { value, offset: pos }
}

function cborEncodeHead(major, value, out) {
  const m = major << 5
  if (value < 24) out.push(m | value)
  else if (value < 256) out.push(m | 24, value)
  else if (value < 65536) out.push(m | 25, value >> 8, value & 255)
  else out.push(m | 26, (value >>> 24) & 255, (value >> 16) & 255, (value >> 8) & 255, value & 255)
}

/** Enc_structure AAD: ["Encrypt", protectedBytes, h''] encoded as RFC 8949 CBOR. */
export function encStructureAad(protectedBytes) {
  const out = []
  cborEncodeHead(4, 3, out)
  const ctx = new TextEncoder().encode('Encrypt')
  cborEncodeHead(3, ctx.length, out); out.push(...ctx)
  cborEncodeHead(2, protectedBytes.length, out); out.push(...protectedBytes)
  cborEncodeHead(2, 0, out)
  return new Uint8Array(out)
}

function readVarint(bytes, pos) {
  let value = 0
  let shift = 0
  for (;;) {
    const b = bytes[pos++]
    value += (b & 127) * 2 ** shift
    if (!(b & 128)) return { value, offset: pos }
    shift += 7
  }
}

/**
 * Strip the single-block CARv1 that `dsh-storage-synapse` stores:
 * varint header length, header, varint block length, 36-byte CID, payload.
 */
export function stripSingleBlockCar(bytes) {
  if (bytes[0] === 0xd8 && bytes[1] === 0x60) return bytes // already a FEE envelope, no CAR
  let pos = 0
  const headerLen = readVarint(bytes, pos); pos = headerLen.offset + headerLen.value
  const blockLen = readVarint(bytes, pos); pos = blockLen.offset
  const payloadLength = blockLen.value - 36
  if (payloadLength < 0 || pos + 36 + payloadLength > bytes.length) throw new Error('fee: malformed single-block CAR')
  return bytes.subarray(pos + 36, pos + 36 + payloadLength)
}

function chunkNonce(baseNonce, index, isLast) {
  const nonce = new Uint8Array(12)
  nonce.set(baseNonce, 0)
  const view = new DataView(nonce.buffer)
  view.setUint32(7, index, false)
  nonce[11] = isLast ? 1 : 0
  return nonce
}

const b64ToBytes = (b64) => typeof Buffer !== 'undefined'
  ? new Uint8Array(Buffer.from(b64, 'base64'))
  : Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

/**
 * Decrypt a FEE scheme 2 envelope (after CAR stripping) with a base64 KEK.
 * When `kidB64` is given, only the recipient with that kid is unwrapped.
 * Returns the plaintext bytes.
 */
export async function decryptFeeSealed(sealed, kekB64, kidB64) {
  const subtle = globalThis.crypto.subtle
  const { value: tagged, offset: envelopeLength } = cborDecodeFirst(sealed, 0)
  if (!tagged || tagged.tag !== 96 || !Array.isArray(tagged.value)) throw new Error('fee: not a COSE_Encrypt (Tag 96) envelope')
  const [protectedBytes, , , recipients] = tagged.value
  if (!(protectedBytes instanceof Uint8Array)) throw new Error('fee: missing protected header')
  const { value: protectedHeader } = cborDecodeFirst(protectedBytes, 0)
  if (!(protectedHeader instanceof Map)) throw new Error('fee: protected header is not a map')
  if (protectedHeader.get(HEADER_ALG) !== ALG_CHUNKED) throw new Error(`fee: unsupported content alg ${String(protectedHeader.get(HEADER_ALG))}`)
  const baseNonce = protectedHeader.get(HEADER_IV)
  const chunkSize = protectedHeader.get(HEADER_CHUNK_SIZE)
  const plaintextLength = protectedHeader.get(HEADER_PLAINTEXT_LENGTH)
  if (!(baseNonce instanceof Uint8Array) || baseNonce.length !== 7) throw new Error('fee: bad base nonce')
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) throw new Error('fee: bad chunk size')

  const kid = kidB64 ? b64ToBytes(kidB64) : undefined
  const recipient = (recipients ?? []).find((r) => {
    if (!Array.isArray(r)) return false
    const unprotected = r[1]
    if (!(unprotected instanceof Map) || unprotected.get(RECIPIENT_ALG) !== -5) return false
    if (!kid) return true
    const rk = unprotected.get(RECIPIENT_KID)
    return rk instanceof Uint8Array && rk.length === kid.length && rk.every((b, i) => b === kid[i])
  })
  if (!recipient) throw new Error('fee: no A256KW recipient matches the key kid')

  const kekKey = await subtle.importKey('raw', b64ToBytes(kekB64), 'AES-KW', false, ['unwrapKey'])
  const cekKey = await subtle.unwrapKey('raw', recipient[2], kekKey, 'AES-KW', { name: 'AES-GCM', length: 256 }, false, ['decrypt'])

  const ciphertext = sealed.subarray(envelopeLength)
  const aad = encStructureAad(protectedBytes)
  const chunkCipherSize = chunkSize + TAG_SIZE
  const chunkCount = plaintextLength !== undefined
    ? Math.max(1, Math.ceil(plaintextLength / chunkSize))
    : Math.max(1, Math.ceil(ciphertext.length / chunkCipherSize))
  const parts = []
  let total = 0
  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkCipherSize
    const end = i === chunkCount - 1 ? ciphertext.length : start + chunkCipherSize
    const plain = new Uint8Array(await subtle.decrypt(
      { name: 'AES-GCM', iv: chunkNonce(baseNonce, i, i === chunkCount - 1), additionalData: aad, tagLength: TAG_SIZE * 8 },
      cekKey, ciphertext.subarray(start, end)))
    parts.push(plain); total += plain.length
  }
  if (plaintextLength !== undefined && total !== plaintextLength) throw new Error('fee: plaintext length mismatch (truncated?)')
  const out = new Uint8Array(total)
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

/** One remote path: CAR strip, then FEE decrypt. */
export async function decryptRemotePiece(pieceBytes, kekB64, kidB64) {
  return decryptFeeSealed(stripSingleBlockCar(pieceBytes), kekB64, kidB64)
}
