/**
 * Phase 3 golden vector, now against the shared implementation: a
 * larger-than-one-piece release sealed here and stored through
 * `dsh-storage-synapse`'s real FBL path must reassemble and decrypt
 * byte-exact through `haven-aol/stream` — the module every web client
 * (haven-dapp, the player card) consumes. No client keeps its own
 * FEE/FBL implementation.
 */
import { createHash, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { deriveFeeKid, encryptFileFee } from '../src/seal.ts'
// @ts-expect-error plain-TS sibling package source
import { fblStoredSource, openSealed, pieceUrlForPiece } from '../../../haven-aol/packages/typescript/src/stream.ts'
// @ts-expect-error plain-TS sibling package source
import { isFblRootCandidate } from '../../../haven-aol/packages/typescript/src/fbl.ts'
// @ts-expect-error plain-TS sibling package source
import { fblInternals, leafSourceForBytes, storeAsFbl } from '../../dsh-storage-synapse/src/fbl.ts'
// @ts-expect-error plain-TS sibling package source
import { packSingleBlockCar } from '../../dsh-storage-synapse/src/singleBlockCar.ts'

const pieceFor = (bytes: Uint8Array) =>
  'bafkzcib' + createHash('sha256').update(bytes).digest('base64url').toLowerCase().replace(/[^a-z2-7]/g, 'a').padEnd(56, 'a').slice(0, 56)

/** In-memory "Filecoin": pieces by PieceCID, leaves as real single-block CARs. */
function fakeNetwork() {
  const pieces = new Map<string, Uint8Array>()
  return {
    pieces,
    deps: {
      storeLeaf: async (bytes: Uint8Array) => {
        const { carBytes, rootCid } = packSingleBlockCar(bytes)
        const piece = pieceFor(carBytes)
        pieces.set(piece, carBytes)
        return { cid: rootCid, pieceCid: piece }
      },
      storeManifest: async (car: Uint8Array) => {
        const piece = pieceFor(car)
        pieces.set(piece, car)
        return { pieceCid: piece }
      },
    },
  }
}

async function withLeafSize<T>(size: number, run: () => Promise<T>): Promise<T> {
  const saved = fblInternals.leafSize
  fblInternals.leafSize = size
  try {
    return await run()
  } finally {
    fblInternals.leafSize = saved
  }
}

describe('haven-aol/stream: FBL reassembly + decrypt (Phase 3)', () => {
  it('sealed file → FBL pieces → shared source → decrypt is byte-exact, ranges included', async () => {
    const kek = new Uint8Array(randomBytes(32))
    const kid = deriveFeeKid(new TextEncoder().encode('fbl-player-vector'))
    const plaintext = new Uint8Array(randomBytes(100_000))
    const sealed = await encryptFileFee(plaintext, kek, { kid })

    await withLeafSize(4096, async () => {
      const net = fakeNetwork()
      const res = await storeAsFbl(leafSourceForBytes(sealed), net.deps)
      expect(res.leafPieces.length).toBeGreaterThan(10)
      expect(isFblRootCandidate(res.cid)).toBe(true)

      const fetched: string[] = []
      const stored = await fblStoredSource({
        rootCid: res.cid,
        manifestBytes: net.pieces.get(res.pieceCid)!,
        fetchPiece: async (piece: string) => {
          fetched.push(piece)
          const hit = net.pieces.get(piece)
          if (!hit) throw new Error(`no piece ${piece}`)
          return hit
        },
      })
      expect(stored).not.toBeNull()

      const obj = await openSealed(stored!, { kek, kid })
      expect(fetched.sort()).toEqual([...res.leafPieces].sort())
      expect(obj.size).toBe(plaintext.length)
      // Whole object and a mid-file range both decrypt byte-exact.
      const whole = await obj.readRange(0, obj.size)
      expect(Buffer.from(whole).equals(Buffer.from(plaintext))).toBe(true)
      const slice = await obj.readRange(50_000, 20_000)
      expect(Buffer.from(slice).equals(Buffer.from(plaintext.subarray(50_000, 70_000)))).toBe(true)
    })
  })

  it('a tampered leaf piece is refused, not decrypted', async () => {
    await withLeafSize(4096, async () => {
      const net = fakeNetwork()
      const res = await storeAsFbl(leafSourceForBytes(new Uint8Array(randomBytes(20_000))), net.deps)
      const victim = res.leafPieces[1]!
      const tampered = new Uint8Array(net.pieces.get(victim)!)
      tampered[tampered.length - 1] ^= 0xff
      net.pieces.set(victim, tampered)
      const stored = await fblStoredSource({
        rootCid: res.cid,
        manifestBytes: net.pieces.get(res.pieceCid)!,
        fetchPiece: async (piece: string) => net.pieces.get(piece)!,
      })
      const kek = new Uint8Array(randomBytes(32))
      // Refused at whichever stage first touches the bad leaf (open or read).
      await expect((async () => {
        const obj = await openSealed(stored!, { kek })
        await obj.readRange(0, 100)
      })()).rejects.toThrow(/leaf|hash|CID/i)
    })
  })

  it('single-piece roots are not FBL candidates', () => {
    const { rootCid } = packSingleBlockCar(new TextEncoder().encode('small'))
    expect(isFblRootCandidate(rootCid)).toBe(false)
  })
})

describe('pieceUrlForPiece', () => {
  it('swaps the trailing piece CID segment (FilBeam and PDP shapes)', () => {
    const manifest = 'bafkzcibmanifest'
    const leaf = 'bafkzcibleaf'
    expect(pieceUrlForPiece(`https://0xabc.filbeam.io/${manifest}`, manifest, leaf))
      .toBe(`https://0xabc.filbeam.io/${leaf}`)
    expect(pieceUrlForPiece(`https://sp.example/public/${manifest}`, manifest, leaf))
      .toBe(`https://sp.example/public/${leaf}`)
    expect(() => pieceUrlForPiece('https://sp.example/other', manifest, leaf)).toThrow(/piece CID/)
  })
})
