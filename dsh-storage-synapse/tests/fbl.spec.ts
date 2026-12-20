/**
 * FBL (files larger than one piece) — transparent to callers: store returns
 * the usual { cid, pieceCid }, retrieve returns the original bytes, and a
 * file under the cap never touches the FBL path.
 */

import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FilecoinBackend } from '../src/synapse.ts'
import {
  buildManifestCar,
  cidBytesToStr,
  fblInternals,
  fblRequired,
  rawLeafCid,
  readManifest,
  retrieveFbl,
  storeAsFbl,
  leafSourceForBytes,
  leafSourceForFile,
  unwrapLeaf,
} from '../src/fbl.ts'
import { encodeRoot } from 'haven-aol'
import { packSingleBlockCar } from '../src/singleBlockCar.ts'

const defaults = { ...fblInternals }
afterEach(() => { Object.assign(fblInternals, defaults) })

const pieceFor = (bytes: Uint8Array) =>
  'bafkzcib' + createHash('sha256').update(bytes).digest('base64url').toLowerCase().replace(/[^a-z2-7]/g, 'a').padEnd(56, 'a').slice(0, 56)

function payload(n: number): Uint8Array {
  const out = new Uint8Array(n)
  for (let i = 0; i < n; i += 1) out[i] = (i * 31 + (i >> 8)) & 0xff
  return out
}

/** In-memory "Filecoin": pieces by PieceCID, with the real single-block CAR wrap. */
function fakeNetwork() {
  const pieces = new Map<string, Uint8Array>()
  const downloads: string[] = []
  return {
    pieces,
    downloads,
    download: async (id: string): Promise<Uint8Array> => {
      downloads.push(id)
      const hit = pieces.get(id)
      if (!hit) throw new Error(`no piece ${id}`)
      return hit
    },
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

describe('size gate', () => {
  it('only files over the per-piece cap need FBL; the cap is unchanged', () => {
    expect(fblRequired(1024)).toBe(false)
    expect(fblRequired(500 * 1024 * 1024)).toBe(false)
    expect(fblRequired(1_065_353_216)).toBe(true)
  })
})

describe('FBL store → manifest → retrieve round trip', () => {
  it('stores leaves + manifest and rejoins byte-exact, fetching each piece once', async () => {
    fblInternals.leafSize = 4096
    const data = payload(4096 * 5 + 123)
    const net = fakeNetwork()
    const res = await storeAsFbl(leafSourceForBytes(data), net.deps)
    expect(res.cid.startsWith('bafyrei')).toBe(true) // dag-cbor root, never a raw cid
    expect(res.pieceCid.startsWith('bafkzcib')).toBe(true)
    expect(res.leafPieces).toHaveLength(6)

    const manifest = readManifest(net.pieces.get(res.pieceCid)!)
    expect(manifest).not.toBeNull()
    expect(manifest!.leaves.map(l => l.piece)).toEqual(res.leafPieces)
    const out = await retrieveFbl(manifest!, net.download)
    expect(Buffer.from(out).equals(Buffer.from(data))).toBe(true)
    expect(net.downloads).toEqual(res.leafPieces)
  })

  it('streams leaves from a file path', async () => {
    fblInternals.leafSize = 1000
    const dir = await mkdtemp(join(tmpdir(), 'fbl-file-'))
    try {
      const data = payload(3500)
      const file = join(dir, 'big.bin')
      await writeFile(file, data)
      const src = await leafSourceForFile(file, data.length)
      expect(src.count).toBe(4)
      const net = fakeNetwork()
      const res = await storeAsFbl(src, net.deps)
      const out = await retrieveFbl(readManifest(net.pieces.get(res.pieceCid)!)!, net.download)
      expect(Buffer.from(out).equals(Buffer.from(data))).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects a leaf whose bytes do not hash to its CID', async () => {
    fblInternals.leafSize = 2048
    const net = fakeNetwork()
    const res = await storeAsFbl(leafSourceForBytes(payload(5000)), net.deps)
    const manifest = readManifest(net.pieces.get(res.pieceCid)!)!
    const bad = packSingleBlockCar(payload(2048).map(b => b ^ 1)).carBytes
    net.pieces.set(res.leafPieces[0]!, bad)
    await expect(retrieveFbl(manifest, net.download)).rejects.toThrow(/integrity check/)
  })

  it('refuses a leaf stored under an unexpected CID', async () => {
    fblInternals.leafSize = 2048
    const net = fakeNetwork()
    await expect(storeAsFbl(leafSourceForBytes(payload(5000)), {
      ...net.deps,
      storeLeaf: async bytes => ({ ...(await net.deps.storeLeaf(bytes)), cid: 'bafkreiwrong' }),
    })).rejects.toThrow(/refusing piece/)
  })

  it('unwrapLeaf accepts raw bytes or a single-block CAR', () => {
    const bytes = payload(300)
    const cid = cidBytesToStr(rawLeafCid(bytes))
    expect(unwrapLeaf(bytes, cid)).toEqual(bytes)
    expect(unwrapLeaf(packSingleBlockCar(bytes).carBytes, cid)).toEqual(bytes)
  })
})

describe('manifest CAR matches haven-cli bytes', () => {
  it('readManifest is null for single-block CARs and garbage', () => {
    expect(readManifest(packSingleBlockCar(payload(200)).carBytes)).toBeNull()
    expect(readManifest(new Uint8Array([1, 2, 3]))).toBeNull()
  })

  it('manifest without an index block is not an FBL file', () => {
    const leaves: Array<[number, Uint8Array]> = [[3, rawLeafCid(payload(3))], [3, rawLeafCid(payload(4))]]
    const { rootCid, blocks } = encodeRoot(leaves)
    expect(() => buildManifestCar(rootCid, blocks, [])).toThrow(/PieceCIDv2/)
  })
})

describe('FilecoinBackend: same contract at every size', () => {
  function backend(net: ReturnType<typeof fakeNetwork>) {
    const be: any = new FilecoinBackend({ getAccount: async () => ({}) as any, rpcUrl: 'https://x.test' })
    be.ensureSynapse = async () => ({ download: async (id: string) => net.download(id) })
    be.preflightUploadFunding = async () => {}
    be.uploadCar = async (open: () => Uint8Array, _len: number, rootCid: string) => {
      const car = open()
      const piece = pieceFor(car)
      net.pieces.set(piece, car)
      be.pieces.set(rootCid, { pieceCid: piece, storedAt: 'now' })
      return { cid: rootCid, pieceCid: piece }
    }
    return be as FilecoinBackend
  }

  it('large store returns { cid, pieceCid }; retrieve works by root CID and by manifest piece', async () => {
    fblInternals.thresholdBytes = 5000
    fblInternals.leafSize = 2000
    const net = fakeNetwork()
    const be = backend(net)
    const data = payload(9000)
    const stored = await be.store(data)
    expect(stored.cid.startsWith('bafyrei')).toBe(true)
    expect(stored.pieceCid).toBeDefined()
    expect(Buffer.from(await be.retrieve(stored.cid)).equals(Buffer.from(data))).toBe(true)
    // A gated record carries the manifest piece; retrieving it rejoins too (no ledger needed).
    ;(be as any).pieces.clear()
    expect(Buffer.from(await be.retrieve(stored.pieceCid!)).equals(Buffer.from(data))).toBe(true)
  })

  it('small store never takes the FBL path', async () => {
    fblInternals.thresholdBytes = 5000
    const net = fakeNetwork()
    const be = backend(net)
    const stored = await be.store(payload(1000))
    expect(stored.cid.startsWith('bafkrei')).toBe(true)
    expect(net.pieces.size).toBe(1)
  })
})
