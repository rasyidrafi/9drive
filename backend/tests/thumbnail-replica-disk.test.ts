import { describe, expect, test } from 'bun:test'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, readdir, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ReplicaDisk, validReplica } from '../src/modules/thumbnail-replicas/disk.js'
import type { Cover } from '../src/modules/thumbnail-replicas/contract.js'

const bytes = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64')
const cover = {
  target: { userId: 'user', kind: 'gallery', id: 'item' },
  revision: 'a'.repeat(64), task: 'image.thumbnail',
  artifact: { receipt: { bytes: bytes.length, mime: 'image/webp', digest: createHash('sha256').update(bytes).digest('hex') } },
} as Cover
const budget = { bytes: 1024 * 1024, floor: 0 }

async function withRoot(fn: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'replica-test-'))
  try { await fn(root) } finally { await rm(root, { recursive: true, force: true }) }
}

describe('replica disk', () => {
  test('rejects malformed or oversized image headers even with matching receipts', () => {
    for (const modified of [
      Buffer.concat([bytes, Buffer.from([0])]),
      Buffer.from(bytes).fill(0xff, 26, 28),
      Buffer.from(bytes).fill(0, 23, 26),
    ]) {
      const invalid = { ...cover, artifact: { ...cover.artifact, receipt: { ...cover.artifact.receipt,
        bytes: modified.length, digest: createHash('sha256').update(modified).digest('hex') } } }
      expect(validReplica(invalid, modified)).toBe(false)
    }
  })
  test('validates extended canvas, hidden image dimensions and animation flags', () => {
    const extended = Buffer.alloc(18)
    extended.write('VP8X')
    extended.writeUInt32LE(10, 4)
    const make = (extension: Buffer, image: Buffer) => {
      const result = Buffer.concat([bytes.subarray(0, 12), extension, image.subarray(12)])
      result.writeUInt32LE(result.length - 8, 4)
      const receipt = { ...cover.artifact.receipt, bytes: result.length,
        digest: createHash('sha256').update(result).digest('hex') }
      return validReplica({ ...cover, artifact: { ...cover.artifact, receipt } }, result)
    }
    expect(make(extended, bytes)).toBe(true)
    const animated = Buffer.from(extended)
    animated[8] = 2
    expect(make(animated, bytes)).toBe(false)
    const oversized = Buffer.from(bytes)
    oversized.writeUInt16LE(385, 26)
    expect(make(extended, oversized)).toBe(false)
  })

  test('stores, replaces without leaking quota, restarts and rejects corruption', async () => withRoot(async root => {
    expect(validReplica(cover, bytes)).toBe(true)
    let disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.canFit(cover)).toBe(true)
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    const allocated = disk.stats().allocated
    expect(await disk.put({ cover, bytes, current: async () => false })).toBe(false)
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    expect(disk.stats().allocated).toBe(allocated)
    disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.read(cover)).toEqual(bytes)
    expect(await disk.identity(cover.revision)).toEqual(cover.target)
    await writeFile(join(root, 'gallery', `${cover.revision}.cover`), Buffer.alloc(256 + bytes.length))
    expect(await disk.read(cover)).toBeUndefined()
    expect(disk.stats().entries).toBe(0)
  }))

  test('replays journal, handles disappearance and enforces floor and class', async () => withRoot(async root => {
    let disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    await writeFile(join(root, 'gallery', `${randomUUID()}.pending`), 'partial')
    await writeFile(join(root, 'gallery', `${randomUUID()}.delete`), 'deleted')
    disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect((await readdir(join(root, 'gallery'))).length).toBe(1)
    await unlink(join(root, 'gallery', `${cover.revision}.cover`))
    expect(await disk.read(cover)).toBeUndefined()
    expect(disk.stats().allocated).toBe(0)
    const full = await ReplicaDisk.create({ root, kind: 'gallery', budget: { bytes: 1, floor: 0 } })
    expect(await full.canFit(cover)).toBe(false)
    const floor = await ReplicaDisk.create({ root, kind: 'gallery', budget: { bytes: budget.bytes, floor: Number.MAX_SAFE_INTEGER } })
    expect(await floor.canFit(cover)).toBe(false)
    const people = await ReplicaDisk.create({ root, kind: 'people', budget })
    expect(await people.canFit(cover)).toBe(false)
  }))

  test('preserves a replica after transient read errors', async () => withRoot(async root => {
    const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    const before = disk.stats()
    const directory = join(root, 'gallery')
    await chmod(directory, 0o000)
    try {
      expect(await disk.read(cover)).toBeUndefined()
      expect(disk.stats()).toEqual(before)
    } finally { await chmod(directory, 0o700) }
    expect(await disk.read(cover)).toEqual(bytes)
  }))

  test('evicts truncated, malformed, mismatched and digest-corrupt replicas', async () => withRoot(async root => {
    const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    const path = join(root, 'gallery', `${cover.revision}.cover`)
    for (const kind of ['truncated', 'header', 'identity', 'digest'] as const) {
      expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
      const stored = await readFile(path)
      if (kind === 'truncated') await writeFile(path, stored.subarray(0, stored.length - 1))
      if (kind === 'header') { stored[0] = 0; await writeFile(path, stored) }
      if (kind === 'digest') { stored[stored.length - 1] ^= 1; await writeFile(path, stored) }
      const requested = kind === 'identity' ? { ...cover, target: { ...cover.target, id: 'other' } } : cover
      expect(await disk.read(requested)).toBeUndefined()
      expect(disk.stats().entries).toBe(0)
    }
  }))

  test('evicts a substituted symlink without following it', async () => withRoot(async root => {
    const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    const path = join(root, 'gallery', `${cover.revision}.cover`)
    const outside = join(root, 'outside')
    await writeFile(outside, 'safe')
    await unlink(path)
    await symlink(outside, path)
    expect(await disk.read(cover)).toBeUndefined()
    expect(disk.stats().entries).toBe(0)
    expect(await readFile(outside, 'utf8')).toBe('safe')
  }))

  test('rejects invalid container dimensions after restart even with a matching digest', async () => withRoot(async root => {
    let disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    const path = join(root, 'gallery', `${cover.revision}.cover`)
    const stored = await readFile(path)
    const invalid = Buffer.from(bytes)
    invalid.writeUInt16LE(385, 26)
    invalid.copy(stored, 256)
    await writeFile(path, stored)
    const receipt = { ...cover.artifact.receipt, digest: createHash('sha256').update(invalid).digest('hex') }
    const invalidCover = { ...cover, artifact: { ...cover.artifact, receipt } }
    disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.read(invalidCover)).toBeUndefined()
    expect(disk.stats().entries).toBe(0)
  }))

  test('does not evict a replacement when an older corrupt read finishes', async () => withRoot(async root => {
    const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    let releaseWrite: () => void = () => undefined
    let writeReady: () => void = () => undefined
    let removalQueued: () => void = () => undefined
    const waitWrite = new Promise<void>(resolve => { releaseWrite = resolve })
    const ready = new Promise<void>(resolve => { writeReady = resolve })
    const queued = new Promise<void>(resolve => { removalQueued = resolve })
    const replacement = disk.put({ cover, bytes, current: async () => { writeReady(); await waitWrite; return true } })
    await ready
    await writeFile(join(root, 'gallery', `${cover.revision}.cover`), Buffer.alloc(256 + bytes.length))
    const remove = disk.remove.bind(disk)
    disk.remove = (...args) => { const result = remove(...args); removalQueued(); return result }
    const corruptRead = disk.read(cover)
    await queued
    releaseWrite()
    expect(await replacement).toBe(true)
    expect(await corruptRead).toBeUndefined()
    expect(await disk.read(cover)).toEqual(bytes)
    expect(disk.stats().entries).toBe(1)
  }))

  test('identity distinguishes invalid data and disappearance from transient I/O errors', async () => withRoot(async root => {
    const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    const directory = join(root, 'gallery')
    const path = join(directory, `${cover.revision}.cover`)
    await chmod(directory, 0o000)
    try {
      await expect(disk.identity(cover.revision)).rejects.toMatchObject({ code: 'EACCES' })
    } finally {
      await chmod(directory, 0o700)
    }
    await writeFile(path, Buffer.alloc(256))
    expect(await disk.identity(cover.revision)).toBeUndefined()
    await unlink(path)
    expect(await disk.identity(cover.revision)).toBeUndefined()
  }))

  test('rejects unsafe files and directory links', async () => withRoot(async root => {
    const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget })
    expect(await disk.put({ cover, bytes, current: async () => true })).toBe(true)
    const path = join(root, 'gallery', `${cover.revision}.cover`)
    await chmod(path, 0o644)
    expect(await disk.read(cover)).toBeUndefined()
    await symlink(root, join(root, 'people'))
    await expect(ReplicaDisk.create({ root, kind: 'people', budget })).rejects.toThrow()
  }))
})
