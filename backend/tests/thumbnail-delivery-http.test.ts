import { describe, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'
import { verifiedHeads } from './artifact-delivery-fixture.js'
import { randomUUID } from 'node:crypto'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { encryptText } = require('../src/utils/crypto.js')
const { processingObjectKey } = require('../src/modules/workers/processing-object.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const { getThumbnail } = require('../src/modules/media/delivery.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { sourceVersion, thumbnailVersion } = require('../src/modules/media/version.js')

// Exercise Express, authorization and S3 signing. No media or provider calls are required.
async function thumbnailFixture() {
  const storage = { etag: '"verified"', status: 200 }
  await verifiedHeads(key => {
    if (storage.status !== 200) throw Object.assign(new Error('storage failure'), { status: storage.status })
    return { bytes: key.startsWith('.9drive-private/thumb/') ? 123 : 113, mime: 'image/webp', etag: storage.etag }
  })
  const original = {
    storage: Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow'),
    session: Reflect.get(prisma.userSession, 'findUnique'),
    file: Reflect.get(prisma, '$queryRaw'),
    current: Reflect.get(prisma.file, 'findUnique'),
    override: Reflect.get(prisma.thumbnailOverride, 'findUnique'),
    job: Reflect.get(prisma.mediaJob, 'findUnique'),
    published: Reflect.get(prisma.mediaJob, 'findMany'),
    transaction: Reflect.get(prisma, '$transaction'),
  }
  const key = (digest: string) => `.9drive-private/thumb/job1/${'d'.repeat(64)}/${digest}.webp`
  const outputA = key('a'.repeat(64))
  const outputB = key('b'.repeat(64))
  const encrypted = encryptText('fixture')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.connectedAccountId, 'account')
    assert.equal(where.connectedAccount.status, 'connected')
    return { bucket: 'fixture', endpoint: 'https://s3.example.test', forcePathStyle: true, region: 'us-east-1',
      accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted }
  })
  const initial = {
    id: 'photo', userId: 'owner', provider: 's3', connectedAccountId: 'account',
    providerFileId: 'private-key', checksum: 'source-1', sizeBytes: 100n,
    mimeType: 'image/png', status: 'active', deletedAt: null, name: 'image.png',
    thumbnailOverrideVersion: null as string | null, thumbnailOverrideSource: null as string | null,
    thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
  }
  let current = { ...initial }
  let job: any
  let alternate: any[] = []
  let jobReads = 0
  let onJobRead: (() => void) | undefined
  let onPublicationScan: (() => void) | undefined
  let override: { fileId: string; version: string; thumbnailReceipt: ReturnType<typeof receipt> } | null
  let onOverrideRead: (() => void) | undefined
  let revoked = false
  let repairs = 0
  const reset = () => {
    current = { ...initial }
    job = { id: 'job1', userId: 'owner', status: 'completed', outputKey: outputA, outputBytes: 123, priority: 100, updatedAt: new Date() }
    jobReads = 0
    alternate = []
    onJobRead = undefined
    onPublicationScan = undefined
    override = null
    onOverrideRead = undefined
    revoked = false
    repairs = 0
  }
  reset()

  Reflect.set(prisma.userSession, 'findUnique', async ({ where }: any) =>
    where.id === 'session' && !revoked || where.id === 'other-session'
      ? { revokedAt: null, expiresAt: new Date(Date.now() + 60_000) } : null)
  function accessible(where: any) {
    return where.id === current.id && where.userId === current.userId &&
      where.status === current.status && current.deletedAt === null
  }
  Reflect.set(prisma, '$queryRaw', async (_sql: TemplateStringsArray, _profile: number, id: string, userId: string) => {
    if (!accessible({ id, userId, status: 'active' })) return []
    return [{ ...current, jobSource: 'older-revision' }]
  })
  Reflect.set(prisma.file, 'findUnique', async ({ where }: any) => accessible(where) ? { ...current } : null)
  Reflect.set(prisma.thumbnailOverride, 'findUnique', async ({ where }: { where: { fileId: string; version: string } }) => {
    const result = override && override.fileId === where.fileId && override.version === where.version ? { ...override } : null
    onOverrideRead?.()
    return result
  })
  Reflect.set(prisma.mediaJob, 'findMany', async ({ where }: any) => {
    assert.equal(where.userId, current.userId)
    assert.equal(where.fileId, current.id)
    assert.equal(where.sourceVersion, sourceVersion(current))
    assert.equal(where.profileVersion, undefined)
    if (job.status !== 'completed' || job.outputKey === null) {
      const rows = alternate
      onPublicationScan?.()
      return rows
    }
    jobReads++
    onJobRead?.()
    return [{ ...job }, ...alternate]
  })
  Reflect.set(prisma.mediaJob, 'findUnique', async ({ where }: any) => {
    assert.equal(where.userId, current.userId)
    jobReads++
    onJobRead?.()
    return { ...job }
  })
  // A missing or malformed receipt must enqueue a new external render.
  Reflect.set(prisma, '$transaction', async (run: any) => run({
    mediaPolicy: { findUnique: async () => null },
    mediaJob: {
      createMany: async () => ({ count: 0 }),
      updateMany: async () => { repairs++; return { count: 1 } },
    },
    $queryRaw: async () => [job],
  }))
  const app = express()
  app.use((_req, res, next) => { res.set('Vary', 'Origin'); next() })
  app.use('/files', fileRouter)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}/files/photo/thumbnail`
  const token = signAccessToken({ sub: 'owner', sid: 'session' })
  const other = signAccessToken({ sub: 'other-owner', sid: 'other-session' })
  const versionUrl = () => `${base}?v=${thumbnailVersion(current)}`
  const request = (url: string, headers: Record<string, string> = {}, method = 'GET') =>
    fetch(url, { method, redirect: 'manual', headers: { Authorization: `Bearer ${token}`, ...headers } })

  onTestFinished(async () => {
    server.close()
    await once(server, 'close')
    Reflect.set(prisma.userSession, 'findUnique', original.session)
    Reflect.set(prisma, '$queryRaw', original.file)
    Reflect.set(prisma.file, 'findUnique', original.current)
    Reflect.set(prisma.thumbnailOverride, 'findUnique', original.override)
    Reflect.set(prisma.mediaJob, 'findUnique', original.job)
    Reflect.set(prisma.mediaJob, 'findMany', original.published)
    Reflect.set(prisma, '$transaction', original.transaction)
    Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', original.storage)
  })

  return {
    reset, storage,
    versionUrl,
    request,
    outputA,
    get current() { return current },
    set current(value: typeof current) { current = value },
    get jobReads() { return jobReads },
    set jobReads(value: typeof jobReads) { jobReads = value },
    set alternate(value: any[]) { alternate = value },
    set onPublicationScan(value: typeof onPublicationScan) { onPublicationScan = value },
    get job() { return job },
    set job(value: typeof job) { job = value },
    outputB,
    get revoked() { return revoked },
    set revoked(value: typeof revoked) { revoked = value },
    other,
    initial,
    get repairs() { return repairs },
    set repairs(value: typeof repairs) { repairs = value },
    base,
    get onJobRead() { return onJobRead },
    set onJobRead(value: typeof onJobRead) { onJobRead = value },
    get override() { return override },
    set override(value: typeof override) { override = value },
    get onOverrideRead() { return onOverrideRead },
    set onOverrideRead(value: typeof onOverrideRead) { onOverrideRead = value },
  }
}

function receipt() {
  const digest = 'c'.repeat(64)
  return { key: processingObjectKey({ jobId: randomUUID(), name: 'thumbnail.webp', digest }), mime: 'image/webp', digest, bytes: 113 }
}

function checkUrl(value: string, key: string) {
  const url = new URL(value)
  assert.equal(url.origin, 'https://s3.example.test')
  assert.equal(url.pathname, '/fixture/' + key)
  assert.ok(url.searchParams.has('X-Amz-Signature'))
  assert.equal(url.searchParams.get('X-Amz-Expires'), '45')
}

async function checkRedirect(response: Response, key: string) {
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal((await response.arrayBuffer()).byteLength, 0)
  checkUrl(response.headers.get('location')!, key)
}

describe('authorized direct thumbnail delivery', () => {
  test('versioned, unversioned and conditional requests authorize a fresh storage redirect', async () => {
    const f = await thumbnailFixture()
    for (const path of [f.base, f.versionUrl()]) {
      for (const etag of ['*', '"old"', 'W/"old"']) {
        await checkRedirect(await f.request(path, { 'If-None-Match': etag }), f.outputA)
      }
      await checkRedirect(await f.request(path, {}, 'HEAD'), f.outputA)
    }
    f.job.outputKey = f.outputB
    await checkRedirect(await f.request(f.versionUrl()), f.outputB)
  })

  test('an older published profile remains valid for the exact source', async () => {
    const f = await thumbnailFixture()
    f.alternate = [{ ...f.job }]
    f.job.status = 'failed'
    await checkRedirect(await f.request(f.versionUrl()), f.outputA)
    assert.equal(f.repairs, 0)
  })

  test('publication after the first lookup is visible without duplicate work', async () => {
    const f = await thumbnailFixture()
    f.job.status = 'queued'
    f.onPublicationScan = () => { f.job.status = 'completed' }
    checkUrl(await getThumbnail(f.current), f.outputA)
    assert.equal(f.repairs, 0)
  })

  test('malformed and unrelated keys cannot be signed or mask a valid alternate', async () => {
    const f = await thumbnailFixture()
    f.alternate = [{ ...f.job }]
    f.job.outputKey = 'other-account/private'
    await checkRedirect(await f.request(f.versionUrl()), f.outputA)
    f.alternate = []
    f.job.status = 'failed'
    assert.equal((await f.request(f.versionUrl())).status, 422)
    f.job.status = 'completed'
    const pending = await f.request(f.versionUrl(), { 'If-None-Match': '*' })
    assert.equal(pending.status, 202)
    assert.equal(pending.headers.get('location'), null)
    assert.equal(f.repairs, 1)
  })

  test('missing or replaced generations queue repair while transient failures leave the receipt intact', async () => {
    const f = await thumbnailFixture()
    f.storage.status = 503
    assert.equal((await f.request(f.base)).status, 502)
    assert.equal(f.repairs, 0)
    f.storage.status = 404
    assert.equal((await f.request(f.base)).status, 202)
    assert.equal(f.repairs, 1)
    f.storage.status = 200
    f.storage.etag = '"unverified"'
    assert.equal((await f.request(f.base)).status, 202)
    assert.equal(f.repairs, 2)
  })

  test('pending is JSON even for wildcard If-None-Match', async () => {
    const f = await thumbnailFixture()
    f.job.status = 'leased'
    const response = await f.request(f.versionUrl(), { 'If-None-Match': '*' })
    assert.equal(response.status, 202)
    assert.deepEqual(await response.json(), { status: 'pending' })
    assert.equal(response.headers.get('location'), null)
  })

  test('authentication, ownership, active status and version precede issuance', async () => {
    const f = await thumbnailFixture()
    const url = f.versionUrl()
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 401)
    assert.equal((await f.request(url, { Authorization: `Bearer ${f.other}` })).status, 404)
    const staleRepair = await f.request(url + '.' + 'a'.repeat(64))
    assert.equal(staleRepair.status, 409)
    assert.equal(staleRepair.headers.get('location'), null)
    assert.equal(f.jobReads, 0)
    f.revoked = true
    assert.equal((await f.request(url)).status, 401)
    f.reset()
    f.current.status = 'trashed'
    assert.equal((await f.request(url)).status, 404)
    f.reset()
    f.current.checksum = 'replaced'
    assert.equal((await f.request(url)).status, 409)
    for (const suffix of ['?v=', '?v=a&v=b']) {
      const response = await f.request(f.base + suffix)
      assert.equal(response.status, 400)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
    }
    assert.equal(f.jobReads, 0)
  })

  test('source, ownership and override changes fence a redirect in flight', async () => {
    const f = await thumbnailFixture()
    for (const [change, status] of [
      [{ checksum: 'replaced' }, 409], [{ status: 'deleted' }, 404], [{ userId: 'other-owner' }, 404],
      [{ thumbnailOverrideVersion: 'new', thumbnailOverrideSource: sourceVersion(f.initial) }, 409],
    ] as const) {
      f.reset()
      f.onJobRead = () => Object.assign(f.current, change)
      const response = await f.request(f.versionUrl())
      assert.equal(response.status, status)
      assert.equal(response.headers.get('location'), null)
    }
    f.reset()
    f.onJobRead = () => { f.current.name = 'renamed.png' }
    await checkRedirect(await f.request(f.versionUrl()), f.outputA)
  })

  test('manual frames use only a valid, current thumbnail receipt', async () => {
    const f = await thumbnailFixture()
    f.current.mimeType = 'video/mp4'
    const automatic = f.versionUrl()
    f.current.thumbnailOverrideSource = sourceVersion(f.current)
    f.current.thumbnailOverrideVersion = 'v1'
    const manual = receipt()
    f.override = { fileId: 'photo', version: 'v1', thumbnailReceipt: manual }
    assert.equal((await f.request(automatic)).status, 409)
    await checkRedirect(await f.request(f.versionUrl()), manual.key)
    assert.equal(f.jobReads, 0)
    const originalKey = manual.key
    manual.key = manual.key.replace('thumbnail.webp', 'poster.webp')
    assert.equal((await f.request(f.versionUrl())).status, 409)
    manual.key = originalKey
    f.onOverrideRead = () => { f.current.thumbnailOverrideVersion = null }
    assert.equal((await f.request(f.versionUrl())).status, 409)
  })
})
