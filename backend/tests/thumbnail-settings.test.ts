import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { sourceVersion, thumbnailVersion } = require('../src/modules/media/version.js')

test('thumbnail settings HTTP: auth, validation, pending/failed state, position and restore', async t => {
  const original = { transaction: prisma.$transaction, session: prisma.userSession.findUnique }
  const file: any = {
    id: 'video', userId: 'owner', provider: 's3', connectedAccountId: 'account', providerFileId: 'original',
    checksum: 'first', sizeBytes: 100n, mimeType: 'video/mp4', status: 'active', deletedAt: null,
    thumbnailPositionX: 0.5, thumbnailPositionY: 0.5, thumbnailOverrideSource: null, thumbnailOverrideVersion: null,
  }
  let row: any = null
  let connected = true
  const tx = {
    $queryRaw: async () => [],
    file: {
      findFirst: async ({ where }: any) => where.id === file.id && where.userId === file.userId
        && file.status === 'active' && file.deletedAt === null && connected ? { ...file, thumbnailOverride: row && { ...row } } : null,
      update: async ({ data }: any) => Object.assign(file, data),
    },
    thumbnailOverride: {
      upsert: async ({ create, update }: any) => { row = row ? { ...row, ...update } : { version: null, timestampMs: null, ...create }; return row },
      update: async ({ data }: any) => { Object.assign(row, data); return row },
      deleteMany: async () => { row = null; return { count: 1 } },
    },
  }
  Reflect.set(prisma, '$transaction', async (run: any) => run(tx))
  Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000), revokedAt: null }))

  const app = express()
  app.use(express.json())
  app.use('/api/files', fileRouter)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    await once(server, 'close')
    Reflect.set(prisma, '$transaction', original.transaction)
    Reflect.set(prisma.userSession, 'findUnique', original.session)
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/api/files/video/thumbnail-settings`
  const owner = signAccessToken({ sub: 'owner', sid: 'one' })
  const other = signAccessToken({ sub: 'other', sid: 'two' })
  const get = (auth = owner) => fetch(url, { headers: { Authorization: `Bearer ${auth}` } })
  const put = (body: unknown, auth = owner) => fetch(url, { method: 'PUT', headers: {
    Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json',
  }, body: JSON.stringify(body) })

  assert.equal((await fetch(url)).status, 401)
  assert.equal((await get(other)).status, 404)
  assert.equal((await put({ x: 0.1, y: 0.2 }, other)).status, 404)
  for (const body of [{ x: -0.1, y: 0.5 }, { x: 0.5, y: 1.1 }, { x: '0.5', y: 0.5 },
    { x: 0.5, y: 0.5, timestampMs: -1 }, { x: 0.5, y: 0.5, timestampMs: 14_400_000 }, { x: 0.5, y: 0.5, timestampMs: '10' }, { x: 0.5, y: 0.5, extra: true }]) {
    assert.equal((await put(body)).status, 400)
  }
  const initial = await get()
  assert.equal(initial.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await initial.json(), { x: 0.5, y: 0.5, timestampMs: null, status: 'ready', thumbnailVersion: thumbnailVersion(file) })
  const initialVersion = thumbnailVersion(file)
  let result = await (await put({ x: 0, y: 1 })).json() as any
  assert.deepEqual(result, { x: 0, y: 1, timestampMs: null, status: 'ready', thumbnailVersion: initialVersion })
  assert.equal(row, null)

  result = await (await put({ x: 0.2, y: 0.3, timestampMs: 12.5 })).json() as any
  assert.deepEqual(result, { x: 0, y: 1, timestampMs: null, status: 'pending', thumbnailVersion: initialVersion })
  assert.equal(row.requestTimestampMs, 12.5)
  assert.match(row.requestId, /^[a-f0-9]{64}$/)
  assert.equal(row.requestSource, sourceVersion(file))
  result = await (await put({ x: 0.7, y: 0.8 })).json() as any
  assert.equal(result.status, 'pending')
  assert.deepEqual([result.x, result.y, row.requestX, row.requestY], [0.7, 0.8, 0.7, 0.8])

  // Simulate an already-published result; a later failed request must leave it visible.
  file.thumbnailOverrideVersion = 'a'.repeat(64)
  file.thumbnailOverrideSource = sourceVersion(file)
  Object.assign(row, { version: file.thumbnailOverrideVersion, timestampMs: 12.5, thumbnail: Buffer.from('old'), poster: Buffer.from('old-poster'), requestStatus: 'failed' })
  result = await (await get()).json() as any
  assert.equal(result.status, 'failed')
  assert.equal(result.timestampMs, 12.5)
  const manualVersion = result.thumbnailVersion
  result = await (await put({ x: 0.1, y: 0.4, timestampMs: 99 })).json() as any
  assert.equal(result.status, 'pending')
  assert.deepEqual([result.x, result.y, result.timestampMs, result.thumbnailVersion], [0.7, 0.8, 12.5, manualVersion])
  assert.equal(row.thumbnail.toString(), 'old')
  result = await (await put({ x: 0.3, y: 0.6, timestampMs: null })).json() as any
  assert.deepEqual(result, { x: 0.3, y: 0.6, timestampMs: null, status: 'ready', thumbnailVersion: initialVersion })
  assert.equal(row, null)
  assert.equal(file.thumbnailOverrideVersion, null)

  file.mimeType = 'image/png'
  assert.equal((await put({ x: 0.5, y: 0.5, timestampMs: 3 })).status, 400)
  assert.equal((await put({ x: 0.5, y: 0.5 })).status, 200)
  connected = false
  assert.equal((await get()).status, 404)
  connected = true
  file.deletedAt = new Date()
  assert.equal((await get()).status, 404)
})
