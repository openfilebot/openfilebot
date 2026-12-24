import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { keyRefOfSidecar, readKeySidecar, resolveKeyRef, writeKeySidecar, type KeySidecar } from '../src/keyRef.ts'
import { decryptFileFee, deriveFeeKid, encryptFileFee } from '../src/seal.ts'
// The browser decryptor the haven-player view ships, tested against the
// real sealer below (golden vector, sprint Spike 5).
// @ts-expect-error plain-JS view module, no types
import { decryptFeeSealed, decryptRemotePiece } from '../../docker/mausbot/player/view/fee.mjs'
// @ts-expect-error plain-TS sibling package source
import { packSingleBlockCar } from '../../dsh-storage-synapse/src/singleBlockCar.ts'

function fixture(): { sidecar: KeySidecar; kek: Uint8Array; kid: Uint8Array } {
  const kek = new Uint8Array(randomBytes(32))
  const kid = new Uint8Array(randomBytes(16))
  const sidecar: KeySidecar = {
    v: 1,
    kekB64: Buffer.from(kek).toString('base64'),
    kidB64: Buffer.from(kid).toString('base64'),
    gateVersion: 3,
    epoch: 42,
    keySha256: createHash('sha256').update(kek).digest('hex'),
    entityKey: null,
  }
  return { sidecar, kek, kid }
}

describe('key sidecar', () => {
  it('writes 0600, round-trips, and resolves by reference', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'haven-keyref-'))
    const path = join(dir, 'song.mp3.enc.key.json')
    const { sidecar, kek, kid } = fixture()
    const keyRef = await writeKeySidecar(path, sidecar)
    expect(keyRef).toBe(keyRefOfSidecar(sidecar))
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const resolved = await resolveKeyRef(keyRef, path)
    expect(Buffer.from(resolved.kekB64, 'base64').equals(Buffer.from(kek))).toBe(true)
    expect(Buffer.from(resolved.kidB64, 'base64').equals(Buffer.from(kid))).toBe(true)
    expect((await readKeySidecar(path)).gateVersion).toBe(3)
    // The key bytes appear only inside the sidecar file itself.
    expect(await readFile(path, 'utf8')).toContain(sidecar.kekB64)
  })

  it('refuses a mismatched keyRef and a tampered key', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'haven-keyref-'))
    const path = join(dir, 'x.key.json')
    const { sidecar } = fixture()
    const keyRef = await writeKeySidecar(path, sidecar)
    await expect(resolveKeyRef('kref_000000000000000000000000', path)).rejects.toThrow(/keyRef mismatch/)
    const tampered = { ...sidecar, kekB64: Buffer.from(randomBytes(32)).toString('base64') }
    await writeFile(path, JSON.stringify(tampered))
    await expect(readKeySidecar(path)).rejects.toThrow(/keySha256 does not match/)
    expect(keyRef).toMatch(/^kref_[0-9a-f]{24}$/)
  })
})

describe('golden vector: view decrypts what seal.ts seals (Spike 5)', () => {
  it('multi-chunk plaintext round-trips through the browser decryptor', async () => {
    const kek = new Uint8Array(randomBytes(32))
    const kid = deriveFeeKid(new TextEncoder().encode('golden-vector-derivation'))
    const plaintext = new Uint8Array(randomBytes(300_000)) // > 1 chunk of 256 KiB
    const sealed = await encryptFileFee(plaintext, kek, { kid })
    const opened = await decryptFeeSealed(sealed, Buffer.from(kek).toString('base64'), Buffer.from(kid).toString('base64'))
    expect(Buffer.from(opened).equals(Buffer.from(plaintext))).toBe(true)
    // And the Node decryptor agrees the envelope was well-formed.
    expect(Buffer.from(await decryptFileFee(sealed, kek, { kid })).equals(Buffer.from(plaintext))).toBe(true)
  })

  it('a CAR-wrapped piece decrypts through decryptRemotePiece; wrong kid fails', async () => {
    const kek = new Uint8Array(randomBytes(32))
    const kid = deriveFeeKid(new TextEncoder().encode('car-vector'))
    const plaintext = new TextEncoder().encode('hello haven player')
    const sealed = await encryptFileFee(plaintext, kek, { kid })
    const { carBytes } = packSingleBlockCar(sealed)
    const opened = await decryptRemotePiece(carBytes, Buffer.from(kek).toString('base64'), Buffer.from(kid).toString('base64'))
    expect(new TextDecoder().decode(opened)).toBe('hello haven player')
    await expect(decryptFeeSealed(sealed, Buffer.from(kek).toString('base64'), Buffer.from(randomBytes(16)).toString('base64')))
      .rejects.toThrow(/no A256KW recipient/)
  })

  it('one v3 epoch KEK opens two files sealed under it', async () => {
    const kek = new Uint8Array(randomBytes(32))
    const kid = deriveFeeKid(new TextEncoder().encode('epoch-bucket'))
    const kekB64 = Buffer.from(kek).toString('base64')
    const kidB64 = Buffer.from(kid).toString('base64')
    for (const text of ['track one', 'track two']) {
      const sealed = await encryptFileFee(new TextEncoder().encode(text), kek, { kid })
      const opened = await decryptFeeSealed(sealed, kekB64, kidB64)
      expect(new TextDecoder().decode(opened)).toBe(text)
    }
  })
})
