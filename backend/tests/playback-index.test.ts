import { test, onTestFinished, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { File } from '@prisma/client'
import { S3Client } from '@aws-sdk/client-s3'
import { once } from 'node:events'
import express from 'express'
import { receipt, signingFixture } from './artifact-delivery-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { issuePreview } = await import('../src/modules/renditions/session.js')
const { artifactDirectory, renditionVersion } = await import('../src/modules/renditions/queue.js')
const { segmentWindow } = await import('../src/modules/renditions/playback-delivery.js')
const { cleanupRenditions } = await import('../src/modules/renditions/cleanup.js')
const { cachedPlayback, playbackFingerprint, storePlayback } = await import('../src/modules/renditions/playback-index-cache.js')
const { validateVideoResult } = await import('../src/modules/renditions/remote-artifacts.js')
const { segmentName } = await import('../src/modules/renditions/playback-index.js')
const { fileRouter } = await import('../src/modules/files/file.routes.js')
const { publicRouter } = await import('../src/modules/public/public.routes.js')
const { errorMiddleware } = await import('../src/middleware/error.middleware.js')

const variant = { height: 720, width: 1280, actualHeight: 720, durations: [4,4,4,4,1], bandwidth: 4000000, average: 2000000, codecs: 'avc1.64001f' }
const grid = { durationMs: 17000, intervalMs: 5000, tileCount: 4, columns: 4, width: 160, height: 90 }
const result = { state: 'ready', poster: 'poster.webp', hls: 'master.m3u8', storyboard: 'storyboard.vtt', variants: [variant], grid }

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'playback-'))
  process.env.RENDITION_ROOT = root
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = { id: 'film', userId: 'owner', connectedAccountId: 'account', provider: 's3',
    providerFileId: 'source', sizeBytes: 100n, mimeType: 'video/mp4', checksum: 'source',
    status: 'active', deletedAt: null, pendingSha256: null } as File
  const job = randomUUID()
  const directory = artifactDirectory(file)
  await mkdir(directory, { recursive: true })
  const names = ['poster.webp', 'storyboard.webp', 'storyboard.vtt', 'master.m3u8', '720p-init.mp4', '720p-playlist.m3u8',
    ...variant.durations.map((_, index) => segmentName(720, index + 1))]
  const proofs = []
  for (const name of names) {
    const mime = name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : name.endsWith('.m4s') ? 'video/iso.segment' :
      name.endsWith('.vtt') ? 'text/vtt' : name.endsWith('.mp4') ? 'video/mp4' : 'image/webp'
    const row = receipt(job, name, mime)
    await writeFile(join(directory, name), JSON.stringify(row))
    proofs.push({ objectKey: row.key, userId: file.userId, accountId: file.connectedAccountId, fileId: file.id,
      digest: row.digest, bytes: BigInt(row.bytes), verifiedVersion: null, verifiedEtag: '"v1"', verifyAfter: null, deleteAfter: null })
  }
  const options = { directory, result, maxBytes: 100000, signal: new AbortController().signal }
  const { rendered } = await validateVideoResult(options)
  await writeFile(join(directory, '.manifest.json'), JSON.stringify({
    ...rendered, version: renditionVersion(file), bytes: 10240, publishedAt: Date.now(),
  }))
  return { file, proofs, options }
}

test('worker index is bounded and matches each tier, segment, grid and receipt', async () => {
  const { options } = await fixture()
  for (const changes of [{ variants: [{ ...variant, durations: [4] }] }, { variants: [variant, variant] },
    { variants: [{ ...variant, height: 360 }] }, { variants: [{ ...variant, durations: [4,4,-4,4,1] }] },
    { variants: [{ ...variant, codecs: 'avc1.64001f\nrelative' }] }, { grid: { ...grid, columns: 1 } },
    { variants: [{ ...variant, path: 'custom' }] }, { storyboard: undefined }]) {
    await assert.rejects(validateVideoResult({ ...options, result: { ...result, ...changes } }), /playback index/)
  }
})

test('only live private previews sign bounded windows and poster grants with zero provider calls', async () => {
  const { file, proofs } = await fixture()
  let active = true
  let revokeOnSign = false
  const replace = (obj: object, key: string, fn: Function) => {
    const old = Reflect.get(obj, key)
    Reflect.set(obj, key, fn)
    onTestFinished(() => { Reflect.set(obj, key, old) })
  }
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((() => { throw Error('unexpected provider request') }) as typeof S3Client.prototype.send)
  onTestFinished(() => {
    const count = send.mock.calls.length
    send.mockRestore()
    assert.equal(count, 0)
  })
  const storage = await (await signingFixture())({ where: { userId: 'owner', connectedAccountId: 'account', connectedAccount: { status: 'connected' } } })
  replace(prisma.s3StorageConfig, 'findMany', async () => [{ ...storage, connectedAccountId: 'account', userId: 'owner' }])
  replace(prisma.privateArtifact, 'findMany', async () => { if (revokeOnSign) active = false; return proofs })
  replace(prisma.file, 'findUnique', async () => active ? file : null)
  replace(prisma.file, 'findFirst', async ({ where }: any) => {
    assert.equal(where.user.sessions.some.revokedAt, null)
    return active ? file : null
  })
  replace(prisma.fileShare, 'findFirst', async () => active ? { file } : null)
  const server = express().use('/files', fileRouter).use('/public', publicRouter).use(errorMiddleware).listen(0, '127.0.0.1')
  onTestFinished(() => { server.closeAllConnections(); server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const base = 'http://127.0.0.1:' + address.port
  const preview = base + issuePreview(file, 'session').path
  const share = base + '/public/files/allowed/preview'
  const read = async (url: string) => {
    const res = await fetch(url)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
    return await res.json() as any
  }
  const manifest = await read(preview + '/media.json')
  assert.equal(manifest.posterGrant.id, file.id)
  assert.equal(manifest.spriteGrant.ifMatch, '"v1"')
  assert.equal(manifest.playback.job, undefined)
  assert.deepEqual(manifest.playback.grid, grid)
  assert.deepEqual(manifest.playback.variants, [variant])
  const path = '/segments/' + manifest.playback.revision + '/720/'
  const first = await read(preview + path + '1')
  assert.deepEqual(first.items.map((item: any) => item.name), ['720p-init.mp4', ...[1,2,3].map(index => segmentName(720, index))])
  for (const item of first.items) {
    assert.equal(item.ifMatch, '"v1"')
    assert.equal(new URL(item.url).searchParams.get('X-Amz-Expires'), '45')
  }
  assert.equal((await read(preview + path + '5')).items.length, 2)
  for (const suffix of ['6', '0', '1/extra']) assert.equal((await fetch(preview + path + suffix)).status, 404)
  assert.equal((await fetch(preview + path.replace('720/', '480/') + '1')).status, 404)
  const shared = await read(share + '/media.json')
  assert.equal(shared.playback, undefined)
  assert.equal(shared.posterGrant, undefined)
  assert.equal(shared.spriteGrant, undefined)
  assert.equal((await fetch(share + path + '1')).status, 404)
  revokeOnSign = true
  assert.equal((await fetch(preview + path + '1')).status, 404)
  assert.equal((await fetch(share + '/media.json')).status, 404)
})

test('window grants reuse the compact publication index and invalidate on change or cleanup', async () => {
  const { file } = await fixture()
  const replace = (obj: object, key: string, fn: Function) => {
    const old = Reflect.get(obj, key)
    Reflect.set(obj, key, fn)
    onTestFinished(() => { Reflect.set(obj, key, old) })
  }
  replace(prisma.privateArtifact, 'findMany', async () => [])
  const directory = artifactDirectory(file)
  const manifestPath = join(directory, '.manifest.json')
  const manifestText = await readFile(manifestPath, 'utf8')
  const manifest = JSON.parse(manifestText) as { playback: { job: string } }
  const revision = createHash('sha256').update(JSON.stringify([renditionVersion(file), manifest.playback.job])).digest('hex')
  const parts = ['segments', revision, '720', '1']
  const refresh = async () => file
  const first = await segmentWindow(file, { parts, refresh })
  assert.equal(first.revision, revision)
  const fingerprint = await playbackFingerprint(directory)
  assert.ok(fingerprint)
  const compact = cachedPlayback(directory, fingerprint.key)
  assert.ok(compact)
  assert.equal(compact.job, manifest.playback.job)
  assert.deepEqual(compact.tiers, [{ height: 720, segmentCount: variant.durations.length }])
  await new Promise(resolve => setTimeout(resolve, 5))
  await writeFile(manifestPath, JSON.stringify({
    ...manifest, playback: { ...manifest.playback, variants: [{ ...variant, durations: [] }] },
  }))
  await assert.rejects(segmentWindow(file, { parts, refresh }), (error: { status?: number }) => error.status === 404)
  await new Promise(resolve => setTimeout(resolve, 5))
  await writeFile(manifestPath, manifestText)
  assert.equal((await segmentWindow(file, { parts, refresh })).revision, revision)
  await new Promise(resolve => setTimeout(resolve, 5))
  await rm(join(directory, 'master.m3u8'))
  await assert.rejects(segmentWindow(file, { parts, refresh }), (error: { status?: number }) => error.status === 404)
  await new Promise(resolve => setTimeout(resolve, 5))
  await writeFile(join(directory, 'master.m3u8'), '{}')
  assert.equal((await segmentWindow(file, { parts, refresh })).revision, revision)
  await assert.rejects(segmentWindow({ ...file, deletedAt: new Date() }, { parts, refresh }),
    (error: { status?: number }) => error.status === 404)
  await assert.rejects(segmentWindow({ ...file, checksum: 'replacement' }, { parts, refresh }),
    (error: { status?: number }) => error.status === 404)
  const old = process.env.RENDITION_CACHE_MAX_BYTES
  const oldGrace = process.env.RENDITION_EVICTION_GRACE_MS
  process.env.RENDITION_CACHE_MAX_BYTES = '1'
  process.env.RENDITION_EVICTION_GRACE_MS = '0'
  onTestFinished(() => {
    if (old === undefined) delete process.env.RENDITION_CACHE_MAX_BYTES
    else process.env.RENDITION_CACHE_MAX_BYTES = old
    if (oldGrace === undefined) delete process.env.RENDITION_EVICTION_GRACE_MS
    else process.env.RENDITION_EVICTION_GRACE_MS = oldGrace
  })
  await cleanupRenditions(process.env.RENDITION_ROOT!, 'video')
  await assert.rejects(segmentWindow(file, { parts, refresh }), (error: { status?: number }) => error.status === 404)
})

test('compact playback cache is bounded by entries and estimated bytes', () => {
  const small = { job: 'job', tiers: [{ height: 720, segmentCount: 20 }] }
  for (let index = 0; index < 80; index++) storePlayback({ directory: `/bounded/small/${index}`, fingerprint: `small-${index}`, value: small })
  assert.equal(cachedPlayback('/bounded/small/0', 'small-0'), undefined)
  assert.deepEqual(cachedPlayback('/bounded/small/79', 'small-79'), small)
  const large = { job: 'job', tiers: [{ height: 360, segmentCount: 7300 }, { height: 720, segmentCount: 7300 }] }
  for (let index = 0; index < 10; index++) storePlayback({ directory: `/bounded/large/${index}`, fingerprint: `large-${index}`, value: large })
  assert.equal(cachedPlayback('/bounded/large/0', 'large-0'), undefined)
  assert.deepEqual(cachedPlayback('/bounded/large/9', 'large-9'), large)
  const oversized = { job: 'job', tiers: [{ height: 360, segmentCount: 40_000 }, { height: 720, segmentCount: 40_000 }] }
  storePlayback({ directory: '/bounded/oversized', fingerprint: 'oversized', value: oversized })
  assert.equal(cachedPlayback('/bounded/oversized', 'oversized'), undefined)
})
