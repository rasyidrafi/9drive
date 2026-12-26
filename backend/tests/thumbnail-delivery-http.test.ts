import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import express from 'express'
import sharp from 'sharp'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { HttpError } = require('../src/utils/http-error.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { sourceVersion, thumbnailVersion } = require('../src/modules/media/version.js')

// Use the real Express router, authentication, conditional response handling
// and durable-output reader, with isolated DB/provider boundaries.
test('authenticated thumbnail HTTP revalidation and version fencing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'thumbnail-http-'))
  const savedDir = process.env.MEDIA_OUTPUT_DIR
  const savedFlag = process.env.THUMBNAIL_REVALIDATION
  process.env.MEDIA_OUTPUT_DIR = dir
  delete process.env.THUMBNAIL_REVALIDATION

  const original = {
    session: Reflect.get(prisma.userSession, 'findUnique'),
    file: Reflect.get(prisma, '$queryRaw'),
    current: Reflect.get(prisma.file, 'findUnique'),
    override: Reflect.get(prisma.thumbnailOverride, 'findUnique'),
    job: Reflect.get(prisma.mediaJob, 'findUnique'),
    transaction: Reflect.get(prisma, '$transaction'),
  }
  const bodyA = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).webp().toBuffer()
  const bodyB = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } }).webp().toBuffer()
  async function output(data: Buffer, nonce: string, content = data) {
    const digest = createHash('sha256').update(data).digest('hex')
    const key = `v1-job1-${nonce}-${digest}.webp`
    await writeFile(join(dir, key), content)
    return key
  }
  const outputA = await output(bodyA, '0000000000000001')
  const outputB = await output(bodyB, '0000000000000002')
  const corrupt = await output(bodyA, '0000000000000003', Buffer.alloc(bodyA.length, 42))

  const initial = {
    id: 'photo', userId: 'owner', provider: 's3', connectedAccountId: 'account',
    providerFileId: 'private-key', checksum: 'source-1', sizeBytes: 100n,
    mimeType: 'image/png', status: 'active', deletedAt: null, name: 'image.png',
    thumbnailOverrideVersion: null as string | null, thumbnailOverrideSource: null as string | null,
    thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
  }
  let current = { ...initial }
  let job: any
  let jobReads = 0
  let onJobRead: (() => void) | undefined
  let override: { fileId: string; version: string; thumbnail: Buffer } | null
  let onOverrideRead: (() => void) | undefined
  let revoked = false
  let repairs = 0
  const reset = () => {
    current = { ...initial }
    job = { id: 'job1', userId: 'owner', status: 'completed', outputKey: outputA, priority: 100, updatedAt: new Date() }
    jobReads = 0
    onJobRead = undefined
    override = null
    onOverrideRead = undefined
    revoked = false
    repairs = 0
    delete process.env.THUMBNAIL_REVALIDATION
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
  Reflect.set(prisma.mediaJob, 'findUnique', async ({ where }: any) => {
    assert.equal(where.userId, current.userId)
    jobReads++
    onJobRead?.()
    return { ...job }
  })
  // The corrupt-output case exercises enqueue's actual repair branch.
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
    fetch(url, { method, headers: { Authorization: `Bearer ${token}`, ...headers } })

  t.after(async () => {
    server.close()
    await once(server, 'close')
    Reflect.set(prisma.userSession, 'findUnique', original.session)
    Reflect.set(prisma, '$queryRaw', original.file)
    Reflect.set(prisma.file, 'findUnique', original.current)
    Reflect.set(prisma.thumbnailOverride, 'findUnique', original.override)
    Reflect.set(prisma.mediaJob, 'findUnique', original.job)
    Reflect.set(prisma, '$transaction', original.transaction)
    if (savedDir === undefined) delete process.env.MEDIA_OUTPUT_DIR
    else process.env.MEDIA_OUTPUT_DIR = savedDir
    if (savedFlag === undefined) delete process.env.THUMBNAIL_REVALIDATION
    else process.env.THUMBNAIL_REVALIDATION = savedFlag
    await rm(dir, { recursive: true, force: true })
  })

  await t.test('200 then authenticated strong 304, lists, weak tags, wildcard and HEAD', async () => {
    reset()
    const url = versionUrl()
    const first = await request(url)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('content-type'), 'image/webp')
    assert.equal(first.headers.get('cache-control'), 'private, no-cache, no-transform')
    assert.match(first.headers.get('vary')!, /Origin/i)
    assert.match(first.headers.get('vary')!, /Authorization/i)
    const etag = first.headers.get('etag')!
    assert.match(etag, /^"[a-f0-9]{64}"$/)
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), bodyA)
    for (const match of [etag, `W/${etag}`, `"other,tag", W/${etag}`, '*']) {
      const response = await request(url, { 'If-None-Match': match, 'Cache-Control': 'no-cache' })
      assert.equal(response.status, 304, match)
      assert.equal(response.headers.get('etag'), etag)
      assert.equal(response.headers.get('cache-control'), 'private, no-cache, no-transform')
      assert.match(response.headers.get('vary')!, /Authorization/i)
      assert.equal((await response.arrayBuffer()).byteLength, 0)
    }
    assert.equal((await request(url, { 'If-None-Match': '"another"' })).status, 200)
    assert.equal((await request(url, { 'If-None-Match': `${etag} invalid` })).status, 200)
    assert.equal((await request(url, { 'If-Modified-Since': 'Wed, 01 Jan 2100 00:00:00 GMT' })).status, 200)
    assert.equal((await request(url, { 'If-Match': '"another"', 'If-None-Match': etag })).status, 412)
    assert.equal((await request(url, { 'If-Match': `W/${etag}`, 'If-None-Match': etag })).status, 412)
    assert.equal((await request(url, { 'If-Match': etag, 'If-None-Match': etag })).status, 304)
    assert.equal((await request(url, { 'If-Match': '*', 'If-None-Match': etag })).status, 304)
    const head = await request(url, {}, 'HEAD')
    assert.equal(head.status, 200)
    assert.equal(Number(head.headers.get('content-length')), bodyA.length)
    assert.equal((await head.arrayBuffer()).byteLength, 0)
    assert.equal((await request(url, { 'If-None-Match': etag }, 'HEAD')).status, 304)
  })

  await t.test('replacement rejects the old version and a changed output changes its strong tag', async () => {
    reset()
    const oldUrl = versionUrl()
    const oldETag = (await request(oldUrl)).headers.get('etag')!
    current = { ...current, checksum: 'source-2' }
    jobReads = 0
    const stale = await request(oldUrl, { 'If-None-Match': oldETag })
    assert.equal(stale.status, 409)
    assert.equal((await stale.json() as any).code, 'THUMBNAIL_VERSION_STALE')
    assert.equal(stale.headers.get('cache-control'), 'private, no-store')
    assert.equal(jobReads, 0)
    const replacement = await request(versionUrl(), { 'If-None-Match': oldETag })
    assert.equal(replacement.status, 200)
    assert.notEqual(replacement.headers.get('etag'), oldETag)
    const priorETag = replacement.headers.get('etag')!
    job.outputKey = outputB // a repair/worker can produce different bytes for the same source
    const repaired = await request(versionUrl(), { 'If-None-Match': priorETag })
    assert.equal(repaired.status, 200)
    assert.notEqual(repaired.headers.get('etag'), priorETag)
    assert.deepEqual(Buffer.from(await repaired.arrayBuffer()), bodyB)
  })

  await t.test('authentication, ownership and active status always precede conditional results', async () => {
    reset()
    const url = versionUrl()
    const etag = (await request(url)).headers.get('etag')!
    const noToken = await fetch(url, { headers: { 'If-None-Match': etag } })
    assert.equal(noToken.status, 401)
    assert.equal(noToken.headers.get('cache-control'), 'private, no-store')
    revoked = true
    const expired = await request(url, { 'If-None-Match': etag })
    assert.equal(expired.status, 401)
    assert.equal(expired.headers.get('cache-control'), 'private, no-store')
    revoked = false
    assert.equal((await request(url, { Authorization: `Bearer ${other}`, 'If-None-Match': etag })).status, 404)
    current.status = 'deleted'
    assert.equal((await request(url, { 'If-None-Match': etag })).status, 404)
    current = { ...initial, userId: 'other-owner' }
    const newOwner = await request(versionUrl(), { Authorization: `Bearer ${other}`, 'If-None-Match': etag })
    assert.equal(newOwner.status, 200)
    assert.notEqual(newOwner.headers.get('etag'), etag)
  })

  await t.test('pending and corrupt outputs cannot be converted by Express into 304', async () => {
    reset()
    const url = versionUrl()
    job.status = 'leased'
    for (const match of ['*', 'W/"arbitrary"']) {
      const pending = await request(url, { 'If-None-Match': match })
      assert.equal(pending.status, 202)
      assert.equal(pending.headers.get('cache-control'), 'private, no-store')
      assert.equal(pending.headers.get('retry-after'), '2')
      assert.equal(pending.headers.get('etag'), null)
      assert.deepEqual(await pending.json(), { status: 'pending' })
    }
    job = { ...job, status: 'completed', outputKey: corrupt }
    const pending = await request(url, { 'If-None-Match': '*' })
    assert.equal(pending.status, 202)
    assert.equal(pending.headers.get('etag'), null)
    assert.equal(repairs, 1)
  })

  await t.test('unversioned requests and the rollback switch are unconditional no-store', async () => {
    reset()
    const etag = (await request(versionUrl())).headers.get('etag')!
    for (const match of ['*', etag]) {
      const legacy = await request(base, { 'If-None-Match': match })
      assert.equal(legacy.status, 200)
      assert.equal(legacy.headers.get('cache-control'), 'private, no-store')
      assert.equal(legacy.headers.get('etag'), null)
      assert.deepEqual(Buffer.from(await legacy.arrayBuffer()), bodyA)
    }
    process.env.THUMBNAIL_REVALIDATION = 'false'
    const disabled = await request(versionUrl(), { 'If-None-Match': '*' })
    assert.equal(disabled.status, 200)
    assert.equal(disabled.headers.get('cache-control'), 'private, no-store')
    assert.equal(disabled.headers.get('etag'), null)
    current.checksum = 'new-source'
    assert.equal((await request(`${base}?v=stale`, { 'If-None-Match': '*' })).status, 409)
  })

  await t.test('fences replacement, trash and access loss while output is being read', async () => {
    reset()
    const url = versionUrl()
    const etag = (await request(url)).headers.get('etag')!
    onJobRead = () => { current = { ...current, checksum: 'replaced' } }
    const replaced = await request(url, { 'If-None-Match': etag })
    assert.equal(replaced.status, 409)
    assert.equal(replaced.headers.get('cache-control'), 'private, no-store')
    reset()
    onJobRead = () => { current.status = 'deleted' }
    assert.equal((await request(url, { 'If-None-Match': etag })).status, 404)
    reset()
    onJobRead = () => { current.userId = 'other-owner' }
    assert.equal((await request(url, { 'If-None-Match': etag })).status, 404)
    reset()
    job.status = 'leased'
    onJobRead = () => { current.checksum = 'replacement' }
    assert.equal((await request(url, { 'If-None-Match': '*' })).status, 409)
    reset()
    onJobRead = () => { current.name = 'renamed.png' }
    assert.equal((await request(url, { 'If-None-Match': etag })).status, 304)
  })

  await t.test('malformed version query is rejected without consulting media', async () => {
    reset()
    for (const suffix of ['?v=', '?v=a&v=b']) {
      const response = await request(`${base}${suffix}`, { 'If-None-Match': '*' })
      assert.equal(response.status, 400)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
    }
    assert.equal(jobReads, 0)
  })

  await t.test('manual bytes supersede jobs, are source-bound and get their own cache identity', async () => {
    reset()
    const oldUrl = versionUrl()
    const old = await request(oldUrl)
    const oldTag = old.headers.get('etag')!
    current.thumbnailOverrideSource = sourceVersion(current)
    current.thumbnailOverrideVersion = 'a'.repeat(64)
    override = { fileId: current.id, version: current.thumbnailOverrideVersion, thumbnail: bodyB }
    job.status = 'failed'
    jobReads = 0
    const stale = await request(oldUrl, { 'If-None-Match': oldTag })
    assert.equal(stale.status, 409)
    assert.equal(stale.headers.get('cache-control'), 'private, no-store')
    const url = versionUrl()
    const result = await request(url, { 'If-None-Match': oldTag })
    assert.equal(result.status, 200)
    assert.notEqual(result.headers.get('etag'), oldTag)
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bodyB)
    assert.equal(jobReads, 0, 'manual output bypasses automatic job state')
    const tag = result.headers.get('etag')!
    current.thumbnailPositionX = 0.8
    assert.equal((await request(url, { 'If-None-Match': tag })).status, 304)

    // A stale/missing row never delivers bytes under the wrong identity and
    // cannot fall through to an automatic representation under that version.
    override.version = 'b'.repeat(64)
    assert.equal((await request(url, { 'If-None-Match': tag })).status, 404)
    override.version = current.thumbnailOverrideVersion
    current.checksum = 'new-source'
    job.status = 'completed'
    assert.equal((await request(url)).status, 409)
    assert.deepEqual(Buffer.from(await (await request(versionUrl())).arrayBuffer()), bodyA)
    current.checksum = initial.checksum
    current.thumbnailOverrideVersion = null
    current.thumbnailOverrideSource = null
    assert.equal((await request(url)).status, 409)
    assert.deepEqual(Buffer.from(await (await request(versionUrl())).arrayBuffer()), bodyA)
  })

  await t.test('publication, removal, source change and owner loss fence in-flight reads', async () => {
    reset()
    const automatic = versionUrl()
    onJobRead = () => {
      current.thumbnailOverrideSource = sourceVersion(current)
      current.thumbnailOverrideVersion = 'a'.repeat(64)
      override = { fileId: current.id, version: current.thumbnailOverrideVersion, thumbnail: bodyB }
    }
    assert.equal((await request(automatic)).status, 409)
    reset()
    job.status = 'failed'
    onJobRead = () => {
      current.thumbnailOverrideSource = sourceVersion(current)
      current.thumbnailOverrideVersion = 'a'.repeat(64)
      override = { fileId: current.id, version: current.thumbnailOverrideVersion, thumbnail: bodyB }
    }
    assert.equal((await request(automatic)).status, 409, 'an automatic failure cannot mask a concurrently published override')
    onJobRead = undefined
    const manual = versionUrl()
    onOverrideRead = () => { current.thumbnailOverrideVersion = 'b'.repeat(64) }
    assert.equal((await request(manual)).status, 409)
    current.thumbnailOverrideVersion = 'a'.repeat(64)
    onOverrideRead = () => { current.thumbnailOverrideVersion = null }
    assert.equal((await request(manual)).status, 409)
    current.thumbnailOverrideVersion = 'a'.repeat(64)
    onOverrideRead = () => { current.checksum = 'replacement' }
    assert.equal((await request(manual)).status, 409)
    current.checksum = initial.checksum
    onOverrideRead = () => { current.userId = 'other-owner' }
    assert.equal((await request(manual)).status, 404)
    current.userId = initial.userId
    onOverrideRead = () => { current.status = 'deleted' }
    assert.equal((await request(manual)).status, 404)
  })

  await t.test('manual frames work for rendition video formats without an automatic thumbnail task', async () => {
    reset()
    current.mimeType = 'video/x-matroska'
    assert.equal((await request(versionUrl())).status, 415)
    current.thumbnailOverrideSource = sourceVersion(current)
    current.thumbnailOverrideVersion = 'a'.repeat(64)
    override = { fileId: current.id, version: current.thumbnailOverrideVersion, thumbnail: bodyB }
    const result = await request(versionUrl())
    assert.equal(result.status, 200)
    assert.deepEqual(Buffer.from(await result.arrayBuffer()), bodyB)
  })
})
