import { afterAll, describe, expect, mock, test } from 'bun:test'
import { createServer } from 'node:net'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { tokenHash } from '../src/modules/workers/runtime.js'
import type { Cover, Target } from '../src/modules/thumbnail-replicas/contract.js'
import { ReplicaDisk } from '../src/modules/thumbnail-replicas/disk.js'

const worker = { id: 'worker', userId: 'owner', credentialHash: tokenHash('secret'), grants: [{ task: 'image.thumbnail' }], processingGrants: [] }
let active = true
let grantCalls = 0
mock.module('../src/config/prisma.js', () => ({ prisma: { registeredWorker: { findFirst: async (query: { where: { credentialHash: string } }) =>
  active && query.where.credentialHash.toLowerCase() === worker.credentialHash.toLowerCase() ? worker : null } } }))
mock.module('../src/modules/s3/browser-artifacts.js', () => ({ workerGrants: async (_db: unknown, items: object[]) => {
  grantCalls++
  return new Map(items.map(item => [item, { url: 'https://example.invalid/pinned', ifMatch: '"etag"', verifiedModifiedMs: 1704067200000 }]))
} }))

const { startReplicaIngress } = await import('../src/modules/thumbnail-replicas/ingress.routes.js')
const { copyReplicaOnce } = await import('../src/modules/thumbnail-replicas/worker-client.js')
const { IngressQueue } = await import('../src/modules/thumbnail-replicas/ingress-queue.js')
const target: Target = { userId: 'owner', kind: 'gallery', id: 'item' }
const image = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#135' } }).webp().toBuffer()
const cover = { target, revision: 'a'.repeat(64), task: 'image.thumbnail', artifact: {
  receipt: { key: 'key', bytes: image.length, digest: createHash('sha256').update(image).digest('hex'), mime: 'image/webp' }, file: {}, cached: false,
} } as Cover
let hint: (target: Target) => void = () => {}
let stopped: (() => void) | undefined
let valid = true
let currentCover = cover
const root = await mkdtemp(join(tmpdir(), 'replica-ingress-'))
const disk = await ReplicaDisk.create({ root, kind: 'gallery', budget: { bytes: 10_000_000, floor: 0 } })

async function freePort() {
  const server = createServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing port')
  await new Promise<void>(resolve => server.close(() => resolve()))
  return address.port
}

describe('private thumbnail hydration', () => {
  test('leases only hinted covers, consumes once and rechecks authorization', async () => {
    const port = await freePort()
    stopped = await startReplicaIngress({ settings: { root: undefined, gallery: { read: false, write: true, bytes: 1 },
      people: { read: false, write: false, bytes: 1 }, workers: new Set(['worker']), floor: 1, port, hydrate: false },
    enqueueSource: fn => { hint = fn; return () => {} }, resolve: async () => [valid ? currentCover : undefined], disk: () => disk })
    const url = `http://127.0.0.1:${port}`
    const claim = () => fetch(`${url}/claim`, { method: 'POST', headers: { Authorization: 'Bearer secret' } })
    expect(await copyReplicaOnce({ endpoint: url, token: 'secret', signal: new AbortController().signal })).toBe(false)
    expect((await (await claim()).json() as { job: unknown }).job).toBeNull()
    hint({ ...target, userId: 'other' })
    hint(target)
    const response = await claim()
    const result = await response.json() as { job: { lease: string; bytes: number; digest: string; url: string; ifMatch: string; verifiedModifiedMs: number } }
    expect(result.job.lease).toMatch(/^[a-f0-9]{64}$/)
    expect(result.job.bytes).toBe(image.length)
    expect(result.job.ifMatch).toBe('"etag"')
    expect(result.job.verifiedModifiedMs).toBe(1704067200000)
    const copy = () => fetch(`${url}/copy`, { method: 'POST', headers: { Authorization: 'Bearer secret',
      'X-Worker-Lease': result.job.lease, 'Content-Type': 'image/webp' }, body: image })
    valid = false
    expect((await copy()).status).toBe(403)
    valid = true
    expect((await copy()).status).toBe(403)
    expect(disk.has(cover)).toBe(false)
    const second = { ...target, id: 'second' }
    const secondCover = { ...cover, target: second, revision: 'c'.repeat(64) }
    valid = true
    currentCover = secondCover
    hint(second)
    const success = await (await claim()).json() as { job: { lease: string } }
    const delivered = await fetch(`${url}/copy`, { method: 'POST', headers: { Authorization: 'Bearer secret',
      'X-Worker-Lease': success.job.lease, 'Content-Type': 'image/webp' }, body: image })
    expect(delivered.status).toBe(204)
    expect((await disk.read(secondCover))?.equals(image)).toBe(true)
    const third = { ...target, id: 'third' }
    currentCover = { ...cover, target: third, revision: 'd'.repeat(64) }
    hint(third)
    const revoked = await (await claim()).json() as { job: { lease: string } }
    worker.grants = []
    const denied = await fetch(`${url}/copy`, { method: 'POST', headers: { Authorization: 'Bearer secret',
      'X-Worker-Lease': revoked.job.lease, 'Content-Type': 'image/webp' }, body: image })
    expect(denied.status).toBe(403)
    expect(disk.has(currentCover)).toBe(false)
    worker.grants = [{ task: 'image.thumbnail' }]
    const originalHash = worker.credentialHash
    worker.credentialHash = originalHash.toUpperCase()
    expect((await claim()).status).toBe(401)
    worker.credentialHash = originalHash
    const originalId = worker.id
    worker.id = 'WORKER'
    expect((await claim()).status).toBe(401)
    worker.id = originalId
    active = false
    expect((await claim()).status).toBe(401)
  })
})
afterAll(async () => { stopped?.(); await rm(root, { recursive: true, force: true }); mock.restore() })


test('queue promotes local misses and caps retries', () => {
  const settings = { root: undefined, gallery: { read: false, write: true, bytes: 1 },
    people: { read: false, write: false, bytes: 1 }, workers: new Set(['worker']), floor: 1, port: 0, hydrate: false }
  const queue = new IngressQueue({ settings, enqueueSource: () => () => {}, resolve: async () => [], disk: () => undefined })
  const bulk = { ...target, id: 'bulk' }
  queue.hint(bulk, 'bulk')
  queue.hint(target)
  expect(queue.take(false)?.target.id).toBe('item')
  queue.hint(bulk)
  const promoted = queue.take(false)
  expect(promoted?.target.id).toBe('bulk')
  if (promoted === undefined) throw new Error('missing entry')
  for (let i = 0; i < 6; i++) { queue.retry(promoted); queue.take(false) }
  expect(promoted.attempts).toBe(5)
  queue.retry(promoted)
  expect(queue.take(false)).toBeUndefined()
})


test('quota failure never signs a storage grant', async () => {
  active = true
  const port = await freePort()
  let enqueue: (value: Target) => void = () => {}
  let resolutions = 0
  const full = { has: () => false, canFit: async () => false } as unknown as ReplicaDisk
  const stop = await startReplicaIngress({ settings: { root: undefined, gallery: { read: false, write: true, bytes: 1 },
    people: { read: false, write: false, bytes: 1 }, workers: new Set(['worker']), floor: 1, port, hydrate: false },
  enqueueSource: fn => { enqueue = fn; return () => {} }, resolve: async targets => { resolutions++; return [{ ...cover, target: targets[0] }] }, disk: () => full })
  try {
    const before = grantCalls
    enqueue(target)
    const response = await fetch(`http://127.0.0.1:${port}/claim`, { method: 'POST', headers: { Authorization: 'Bearer secret' } })
    expect((await response.json() as { job: unknown }).job).toBeNull()
    expect(grantCalls).toBe(before)
    expect(resolutions).toBe(1)
    worker.grants = []
    enqueue({ ...target, id: 'second' })
    const next = await fetch(`http://127.0.0.1:${port}/claim`, { method: 'POST', headers: { Authorization: 'Bearer secret' } })
    expect((await next.json() as { job: unknown }).job).toBeNull()
    expect(resolutions).toBe(2)
    worker.grants = [{ task: 'image.thumbnail' }]
  } finally { stop() }
})
