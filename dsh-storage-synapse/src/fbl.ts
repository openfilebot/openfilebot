/**
 * Flexible Byte Layout (FBL) for files too large for one Filecoin piece.
 *
 * Transparent to callers: `ctx.synapse.store` / `retrieve` and the
 * `synapse_pin` tool keep their contracts. A file under the per-piece cap
 * stores exactly as before; a larger one is sliced into leaf pieces under
 * one FBL root CID plus a manifest piece, and `retrieve` rejoins it. The
 * returned `{ cid, pieceCid }` have the same shapes as always (cid = root,
 * pieceCid = the piece a gated record addresses — here the manifest piece),
 * so nothing downstream (playbooks, Arkiv records, aol_decrypt) changes.
 *
 * Wire format is haven-cli's (`haven_cli/services/fbl.py`): a CARv1 whose
 * root is the FBL root CID, holding the FBL blocks plus one index block
 * `{haven_fbl_piece_index: [leafPieceCid, ...]}`. The codec itself
 * (planLeaves / encodeRoot / reader / manifest parse) is haven-aol's.
 *
 * Declared FBL lengths are hints (FBL spec: "length is not secure"): they
 * never drive quota or allocation here; every leaf is verified by SHA-256
 * against its CID and by length against the tree before it is used.
 *
 * @module dsh-storage-synapse/fbl
 */

import { createHash } from 'node:crypto'
import {
  FBL_LAYOUT_ID,
  LEAF_SIZE_BYTES,
  MAX_LEAVES,
  cidBytesToStr,
  cidStrToBytes,
  createFblReader,
  encodeRoot,
  extractPieceIndex,
  leafPiecesFromManifest,
  parseManifestCar,
  planLeaves,
} from 'haven-aol'
import { encodeVarint } from './singleBlockCar.ts'

export { FBL_LAYOUT_ID, LEAF_SIZE_BYTES, MAX_LEAVES, cidBytesToStr, cidStrToBytes, planLeaves }

/** Synapse SDK hard per-piece limit (bytes), same constant as haven-cli. */
export const MAX_PIECE_BYTES = 1_065_353_216
/** Safety margin on the CAR/provider overhead (haven-cli: 1.01 CAR x 1.05 margin). */
const PIECE_SAFETY = 1.01 * 1.05

/** Test seam: shrink the cap / leaf size so the FBL path runs on small payloads. */
export const fblInternals: { thresholdBytes: number; leafSize: number } = {
  thresholdBytes: Math.floor(MAX_PIECE_BYTES / PIECE_SAFETY),
  leafSize: LEAF_SIZE_BYTES,
}

/** True when stored bytes cannot fit one piece and need the FBL layout. */
export function fblRequired(dataLength: number): boolean {
  return dataLength > fblInternals.thresholdBytes
}

const CODEC_DAG_CBOR = 0x71
const CODEC_RAW = 0x55

function cidFor(codec: number, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + 32)
  out.set([0x01, codec, 0x12, 0x20], 0)
  out.set(createHash('sha256').update(bytes).digest(), 4)
  return out
}

export function rawLeafCid(bytes: Uint8Array): Uint8Array {
  return cidFor(CODEC_RAW, bytes)
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}

function cborHead(major: number, value: number): Uint8Array {
  if (value < 24) return new Uint8Array([(major << 5) | value])
  if (value < 0x100) return new Uint8Array([(major << 5) | 24, value])
  return new Uint8Array([(major << 5) | 25, value >> 8, value & 0xff])
}

function cborText(s: string): Uint8Array {
  const b = new TextEncoder().encode(s)
  return concat([cborHead(3, b.length), b])
}

const INDEX_KEY = 'haven_fbl_piece_index'

/**
 * Pack FBL blocks + the leaf→piece index block into one CARv1 rooted at the
 * FBL root (byte-identical to haven-cli's `build_manifest_car`).
 */
export function buildManifestCar(
  rootCid: Uint8Array,
  blocks: Array<{ cid: Uint8Array; block: Uint8Array }>,
  leafPieces: readonly string[],
): { car: Uint8Array; rootCid: string } {
  if (leafPieces.length === 0 || leafPieces.some(p => !p.startsWith('bafkzcib'))) {
    throw new Error('dsh-storage-synapse: FBL manifest needs PieceCIDv2 strings for every leaf')
  }
  const header = concat([
    new Uint8Array([0xa2, 0x65, 0x72, 0x6f, 0x6f, 0x74, 0x73, 0x81, 0xd8, 0x2a, 0x58, rootCid.length + 1, 0x00]),
    rootCid,
    new Uint8Array([0x67, 0x76, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e, 0x01]),
  ])
  const indexBlock = concat([
    new Uint8Array([0xa1]), cborText(INDEX_KEY),
    cborHead(4, leafPieces.length), ...leafPieces.map(cborText),
  ])
  const sections: Uint8Array[] = [encodeVarint(header.length), header]
  const seen = new Set<string>()
  for (const { cid, block } of [...blocks, { cid: cidFor(CODEC_DAG_CBOR, indexBlock), block: indexBlock }]) {
    const key = Buffer.from(cid).toString('hex')
    if (seen.has(key)) continue
    seen.add(key)
    sections.push(encodeVarint(cid.length + block.length), cid, block)
  }
  return { car: concat(sections), rootCid: cidBytesToStr(rootCid) }
}

/** Root CID from a CARv1 header (tag-42 link), or null. */
export function carRootCid(data: Uint8Array): Uint8Array | null {
  const head = data.subarray(0, 160)
  for (let i = 0; i + 4 < head.length; i += 1) {
    if (head[i] === 0xd8 && head[i + 1] === 0x2a && head[i + 2] === 0x58 && head[i + 4] === 0x00) {
      const len = head[i + 3]! - 1
      const cid = head.subarray(i + 5, i + 5 + len)
      return cid.length === len ? new Uint8Array(cid) : null
    }
  }
  return null
}

/** Cheap pre-filter: piece CIDs and dag-cbor roots may be FBL manifests; the index block is the proof. */
export function looksLikeManifestCandidate(cid: string): boolean {
  if (cid.startsWith('bafkzcib')) return true
  try { return cidStrToBytes(cid)[1] === CODEC_DAG_CBOR } catch { return false }
}

export interface ManifestView {
  rootCid: Uint8Array
  blocks: Map<string, Uint8Array>
  leaves: Array<{ cid: string; piece: string; length: number }>
}

/** Parse bytes as an FBL manifest CAR; null when they are anything else. */
export function readManifest(data: Uint8Array): ManifestView | null {
  try {
    const rootCid = carRootCid(data)
    if (rootCid === null || rootCid[1] !== CODEC_DAG_CBOR) return null
    const blocks = parseManifestCar(data)
    if (extractPieceIndex(blocks) === null) return null
    const leaves = leafPiecesFromManifest(rootCid, blocks)
    return leaves === null ? null : { rootCid, blocks, leaves }
  } catch {
    return null
  }
}

/** Leaf bytes from a downloaded piece: raw bytes or a single-block CAR, verified against the leaf CID. */
export function unwrapLeaf(data: Uint8Array, leafCid: string): Uint8Array {
  const want = Buffer.from(cidStrToBytes(leafCid).subarray(4)).toString('hex')
  const matches = (b: Uint8Array): boolean => createHash('sha256').update(b).digest('hex') === want
  if (matches(data)) return data
  try {
    for (const block of parseManifestCar(data).values()) if (matches(block)) return block
  } catch {}
  throw new Error(`dsh-storage-synapse: FBL leaf ${leafCid} failed integrity check (bytes do not hash to the leaf CID) — provider returned corrupted bytes; retry retrieval or inspect pin health with synapse_pin_status`)
}

/** One leaf's bytes, produced lazily so a huge file is never fully in memory. */
export interface LeafSource {
  readonly count: number
  read(index: number): Promise<Uint8Array>
  readonly totalBytes: number
}

export function leafSourceForBytes(data: Uint8Array): LeafSource {
  const spans = planLeaves(data.length, fblInternals.leafSize)
  return {
    count: spans.length,
    totalBytes: data.length,
    read: async i => { const [o, n] = spans[i]!; return data.subarray(o, o + n) },
  }
}

export async function leafSourceForFile(path: string, size: number): Promise<LeafSource> {
  const { open } = await import('node:fs/promises')
  const spans = planLeaves(size, fblInternals.leafSize)
  return {
    count: spans.length,
    totalBytes: size,
    read: async i => {
      const [offset, length] = spans[i]!
      const fh = await open(path, 'r')
      try {
        const buf = new Uint8Array(length)
        let got = 0
        while (got < length) {
          const { bytesRead } = await fh.read(buf, got, length - got, offset + got)
          if (bytesRead === 0) throw new Error(`dsh-storage-synapse: ${path} changed size during FBL slicing — ensure no process is still writing to the file before calling synapse_pin`)
          got += bytesRead
        }
        return buf
      } finally {
        await fh.close()
      }
    },
  }
}

export interface FblStoreDeps {
  /** Store one leaf as a normal single-block piece. */
  storeLeaf(bytes: Uint8Array): Promise<{ cid: string; pieceCid?: string | undefined }>
  /** Upload the manifest CAR (root = FBL root) as one piece. */
  storeManifest(car: Uint8Array, rootCid: string): Promise<{ pieceCid?: string | undefined }>
}

/** Resume/checkpoint hooks for a multi-leaf store (see {@link storeAsFbl}). */
export interface FblStoreRepair {
  /**
   * Leaf PieceCIDs committed by an earlier interrupted attempt, in order.
   * Leaves at these indices are hash-verified from source but not
   * re-uploaded — the piece already exists; only the missing tail uploads.
   */
  knownLeafPieces?: readonly string[] | undefined
  /** Awaited after each newly stored leaf (progress checkpointing: persist `pieceCid` at `index`). */
  onLeafStored?: ((index: number, total: number, leafPieceCid: string) => void | Promise<void>) | undefined
}

/** Slice, upload leaves, then the manifest. Returns the FBL root + manifest piece + ordered leaf pieces. */
export async function storeAsFbl(
  source: LeafSource,
  deps: FblStoreDeps,
  repair?: FblStoreRepair,
): Promise<{ cid: string; pieceCid: string; leafPieces: string[] }> {
  if (source.count > MAX_LEAVES) {
    const maxMib = Math.floor((MAX_LEAVES * fblInternals.leafSize) / (1024 * 1024))
    throw new Error(`dsh-storage-synapse: file needs ${source.count} FBL leaves (max ${MAX_LEAVES}, ~${maxMib} MiB) — split the archive into smaller parts before calling synapse_pin`)
  }
  const leaves: Array<[number, Uint8Array]> = []
  const leafPieces: string[] = []
  for (let i = 0; i < source.count; i += 1) {
    const bytes = await source.read(i)
    const expected = cidBytesToStr(rawLeafCid(bytes))
    const known = repair?.knownLeafPieces?.[i]
    if (typeof known === 'string' && known.startsWith('bafkzcib')) {
      // Checkpointed by an earlier attempt for this exact content: the leaf
      // bytes were just re-hashed against `expected`, so the recorded piece
      // addresses them. Skip the upload — commit-early, resume the tail.
      leaves.push([bytes.length, rawLeafCid(bytes)])
      leafPieces.push(known)
      console.log(`[synapse] FBL leaf ${i + 1}/${source.count} resumed ${expected} -> ${known}`)
      continue
    }
    const stored = await deps.storeLeaf(bytes)
    if (stored.cid !== expected) {
      throw new Error(`dsh-storage-synapse: FBL leaf ${i} stored under ${stored.cid}, expected ${expected} — refusing piece`)
    }
    if (!stored.pieceCid) throw new Error(`dsh-storage-synapse: FBL leaf ${i} upload returned no PieceCID`)
    leaves.push([bytes.length, rawLeafCid(bytes)])
    leafPieces.push(stored.pieceCid)
    console.log(`[synapse] FBL leaf ${i + 1}/${source.count} stored ${expected} -> ${stored.pieceCid}`)
    await repair?.onLeafStored?.(i, source.count, stored.pieceCid)
  }
  const { rootCid, blocks } = encodeRoot(leaves)
  const { car, rootCid: rootStr } = buildManifestCar(rootCid, blocks, leafPieces)
  const manifest = await deps.storeManifest(car, rootStr)
  if (!manifest.pieceCid) throw new Error('dsh-storage-synapse: FBL manifest upload returned no PieceCID')
  return { cid: rootStr, pieceCid: manifest.pieceCid, leafPieces }
}

/**
 * Rejoin an FBL file: verify and copy leaf by leaf through the FBL reader
 * (peak memory ≈ output + one leaf). `fetchPiece` returns a piece's downloaded bytes.
 */
export async function retrieveFbl(
  manifest: ManifestView,
  fetchPiece: (pieceCid: string) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const byCid = new Map<string, Uint8Array>()
  const reader = createFblReader({
    rootCid: manifest.rootCid,
    fetchBlock: cid => {
      const key = cidBytesToStr(cid)
      const hit = byCid.get(key) ?? manifest.blocks.get(Buffer.from(cid).toString('hex'))
      if (!hit) throw new Error(`dsh-storage-synapse: FBL block ${key} not available`)
      return hit
    },
  })
  let total = 0
  for (const leaf of manifest.leaves) total += leaf.length
  if (reader.size() !== total) throw new Error('dsh-storage-synapse: FBL manifest lengths are inconsistent')
  const out = new Uint8Array(total)
  let offset = 0
  for (const leaf of manifest.leaves) {
    const bytes = unwrapLeaf(await fetchPiece(leaf.piece), leaf.cid)
    byCid.clear()
    byCid.set(leaf.cid, bytes)
    out.set(reader.readRange(offset, leaf.length), offset)
    offset += leaf.length
  }
  return out
}
