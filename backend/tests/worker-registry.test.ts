import { afterAll, beforeAll, beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js') as typeof import('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const { workerRegistryRouter } = require('../src/modules/workers/registry.routes.js') as typeof import('../src/modules/workers/registry.routes.js')
const { normalizeRegistryWorker } = require('../src/modules/workers/registry.js') as typeof import('../src/modules/workers/registry.js')
const { builtinStatus: mediaBuiltinStatus } = require('../src/modules/media/auth.js') as typeof import('../src/modules/media/auth.js')
const { builtinStatus: compressionBuiltinStatus } = require('../src/modules/compression/auth.js') as typeof import('../src/modules/compression/auth.js')

type Row = Record<string, any>

const owner = randomUUID()
const otherAdmin = randomUUID()
const member = randomUUID()
const disabledAdmin = randomUUID()
const ownerToken = signAccessToken({ sub: owner, sid: randomUUID() })
const otherAdminToken = signAccessToken({ sub: otherAdmin, sid: randomUUID() })
const memberToken = signAccessToken({ sub: member, sid: randomUUID() })
const disabledAdminToken = signAccessToken({ sub: disabledAdmin, sid: randomUUID() })

const users = new Map<string, { role: string; status: string }>([
  [owner, { role: 'admin', status: 'active' }],
  [otherAdmin, { role: 'admin', status: 'active' }],
  [member, { role: 'user', status: 'active' }],
  [disabledAdmin, { role: 'admin', status: 'disabled' }],
])

const workers = new Map<string, Row>()
const findManyCalls: Row[] = []

function addWorker(over: Row = {}): Row {
  const row: Row = {
    id: randomUUID(),
    userId: owner,
    name: 'Worker',
    status: 'active',
    managedKey: null,
    grants: [],
    maxConcurrency: 1,
    lastSeenAt: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    compressionGrants: null,
    compressionTasks: null,
    compressionConcurrency: 1,
    compressionHeartbeatAt: null,
    compressionCooldownUntil: null,
    mediaFormats: null,
    mediaCapacity: 1,
    mediaHeartbeatAt: null,
    mediaOnlineSince: null,
    mediaCooldownUntil: null,
    credentialHash: 'secret-credential-hash',
    sessionHash: 'secret-session-hash',
    enrollmentHash: 'secret-enrollment-hash',
    cloudConfig: 'encrypted-provider-secret',
    cloudError: 'provider-diagnostic-secret',
    ...over,
  }
  workers.set(row.id, row)
  return row
}

test('normalizes AI grants alongside compression without labeling media grants as AI', () => {
  const now = new Date()
  const mixed = addWorker({
    lastSeenAt: now, compressionGrants: ['image.compress'],
    grants: [{ task: 'image.caption', modelId: 'model', modelRevision: 'v1' }],
  })
  const result = normalizeRegistryWorker(mixed as Parameters<typeof normalizeRegistryWorker>[0], { now })
  assert.equal(result.ai?.grants[0]?.task, 'image.caption')
  assert.ok(result.compression)
  const media = addWorker({ grants: [{ task: 'image.thumbnail' }], mediaFormats: ['image/jpeg'] })
  assert.equal(normalizeRegistryWorker(media as Parameters<typeof normalizeRegistryWorker>[0], { now }).ai, null)
})

function pick(row: Row, select: Row): Row {
  const result: Row = {}
  for (const [key, enabled] of Object.entries(select)) {
    if (enabled === true) result[key] = row[key]
  }
  return result
}

function newestFirst(left: Row, right: Row): number {
  return right.createdAt.getTime() - left.createdAt.getTime() ||
    right.id.localeCompare(left.id)
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({
  expiresAt: new Date(Date.now() + 60_000),
  revokedAt: null,
}))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => {
  const row = users.get(where.id)
  return row ? { ...row } : null
})
Reflect.set(prisma.workerPolicy, 'findUnique', async () => null)
Reflect.set(prisma.mediaPolicy, 'findUnique', async () => null)
Reflect.set(prisma.compressionPolicy, 'findUnique', async () => null)
Reflect.set(prisma.registeredWorker, 'findMany', async (args: Row) => {
  if (args.select?.status) findManyCalls.push(args)
  return [...workers.values()]
    .filter((row) => row.userId === args.where?.userId)
    .sort(newestFirst)
    .map((row) => pick(row, args.select))
})

let base: string
let server: ReturnType<ReturnType<typeof express>['listen']>

beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/system/workers', workerRegistryRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/system/workers`
})

beforeEach(() => {
  workers.clear()
  findManyCalls.length = 0
})

afterAll(() => new Promise<void>((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve())
}))

async function call(method: string, path: string, token: string | null = ownerToken) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text ? JSON.parse(text) as any : null,
    headers: response.headers,
    text,
  }
}

test('registry requires an authenticated active administrator before any worker read', async () => {
  const missing = await call('GET', '', null)
  assert.equal(missing.status, 401)
  assert.deepEqual(missing.body, { code: 'AUTH_REQUIRED', message: 'Bearer token required.' })
  assert.equal(missing.headers.get('cache-control'), 'private, no-store')
  assert.equal(missing.headers.get('x-content-type-options'), 'nosniff')
  assert.match(String(missing.headers.get('vary')), /Authorization/)

  const invalid = await call('GET', '', 'not-a-token')
  assert.equal(invalid.status, 401)
  assert.deepEqual(invalid.body, { code: 'AUTH_INVALID_TOKEN', message: 'Invalid token.' })

  const nonAdmin = await call('GET', '', memberToken)
  assert.equal(nonAdmin.status, 403)
  assert.deepEqual(nonAdmin.body, { code: 'ADMIN_REQUIRED', message: 'Administrator access required.' })

  const disabled = await call('GET', '', disabledAdminToken)
  assert.equal(disabled.status, 403)
  assert.deepEqual(disabled.body, { code: 'ADMIN_REQUIRED', message: 'Administrator access required.' })

  assert.equal(findManyCalls.length, 0)
})

test('registry returns only the authenticated owner workers without secrets', async () => {
  const older = addWorker({
    name: 'Older',
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
  })
  const newer = addWorker({
    name: 'Newer',
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
  })
  const foreign = addWorker({
    userId: otherAdmin,
    name: 'Foreign',
    createdAt: new Date('2026-01-03T00:00:00.000Z'),
  })

  const response = await call('GET', '', ownerToken)
  assert.equal(response.status, 200)
  assert.equal(findManyCalls.length, 1)
  assert.deepEqual(findManyCalls[0].where, { userId: owner })
  assert.deepEqual(findManyCalls[0].orderBy, [{ createdAt: 'desc' }, { id: 'desc' }])

  const selectedKeys = Object.keys(findManyCalls[0].select)
  for (const field of [
    'credentialHash', 'sessionHash', 'enrollmentHash', 'cloudConfig', 'cloudError',
  ]) {
    assert.equal(selectedKeys.includes(field), false, field)
  }

  assert.deepEqual(
    response.body.workers.map((worker: Row) => worker.id),
    [newer.id, older.id],
  )
  assert.deepEqual(
    Object.keys(response.body.workers[0]).sort(),
    ['ai', 'compression', 'createdAt', 'id', 'lastSeenAt', 'managed', 'media', 'name', 'processing', 'status'],
  )
  for (const secret of [
    'secret-credential-hash', 'secret-session-hash', 'secret-enrollment-hash',
    'encrypted-provider-secret', 'provider-diagnostic-secret',
  ]) {
    assert.equal(response.text.includes(secret), false, secret)
  }

  const foreignResponse = await call('GET', '', otherAdminToken)
  assert.equal(foreignResponse.status, 200)
  assert.equal(findManyCalls[1].where.userId, otherAdmin)
  assert.deepEqual(
    foreignResponse.body.workers.map((worker: Row) => worker.id),
    [foreign.id],
  )
})

test('normalizes media grants, formats, heartbeat and effective concurrency', async () => {
  const recent = new Date(Date.now() - 5_000)
  const cooldown = new Date(Date.now() + 30_000)
  addWorker({
    name: 'Thumbnail worker',
    grants: [
      { task: 'image.thumbnail' },
      { task: 'video.thumbnail' },
      { task: 'unknown' },
      null,
      'image.thumbnail',
      { task: 'image.thumbnail' },
    ],
    mediaFormats: ['image/jpeg', 'image/png', 'image/jpeg', 42],
    mediaCapacity: 4,
    maxConcurrency: 2,
    mediaHeartbeatAt: recent,
    mediaOnlineSince: recent,
    mediaCooldownUntil: cooldown,
  })

  const response = await call('GET', '', ownerToken)
  const worker = response.body.workers[0]
  assert.deepEqual(worker.media.grants, ['image.thumbnail', 'video.thumbnail'])
  assert.deepEqual(worker.media.formats, ['image/jpeg', 'image/png'])
  assert.equal(worker.media.heartbeatAt, recent.toISOString())
  assert.equal(worker.media.online, true)
  assert.equal(worker.media.concurrency, 2)
  assert.equal(worker.media.onlineSince, recent.toISOString())
  assert.equal(worker.media.cooldownUntil, cooldown.toISOString())
  assert.equal(worker.compression, null)
  assert.equal(worker.ai, null)
})

test('marks stale or paused media workers offline and tolerates malformed media data', async () => {
  const stale = addWorker({
    name: 'Stale media',
    grants: { unexpected: true },
    mediaFormats: { bad: true },
    mediaCapacity: 3,
    maxConcurrency: 1,
    mediaHeartbeatAt: new Date(Date.now() - 60_000),
  })
  const paused = addWorker({
    name: 'Paused media',
    grants: [{ task: 'image.thumbnail' }],
    mediaFormats: ['image/jpeg'],
    mediaHeartbeatAt: new Date(),
    status: 'paused',
  })

  const response = await call('GET', '', ownerToken)
  const staleWorker = response.body.workers.find((worker: Row) => worker.id === stale.id)
  assert.deepEqual(staleWorker.media.grants, [])
  assert.deepEqual(staleWorker.media.formats, [])
  assert.equal(staleWorker.media.online, false)
  assert.equal(staleWorker.media.concurrency, 1)
  assert.equal(staleWorker.ai, null)

  const pausedWorker = response.body.workers.find((worker: Row) => worker.id === paused.id)
  assert.equal(pausedWorker.media.online, false)
  assert.deepEqual(pausedWorker.media.grants, ['image.thumbnail'])
})

test('normalizes compression grants, advertised tasks, heartbeat and concurrency', async () => {
  const recent = new Date(Date.now() - 5_000)
  const cooldown = new Date(Date.now() + 30_000)
  addWorker({
    name: 'Compression worker',
    grants: [],
    compressionGrants: ['image.compress', 'video.compress', 'bogus', 'image.compress', 3],
    compressionTasks: ['video.compress', 'bogus'],
    compressionConcurrency: 3,
    compressionHeartbeatAt: recent,
    compressionCooldownUntil: cooldown,
    maxConcurrency: 1,
  })

  const response = await call('GET', '', ownerToken)
  const worker = response.body.workers[0]
  assert.deepEqual(worker.compression.grants, ['image.compress', 'video.compress'])
  assert.deepEqual(worker.compression.advertisedTasks, ['video.compress'])
  assert.equal(worker.compression.heartbeatAt, recent.toISOString())
  assert.equal(worker.compression.online, true)
  assert.equal(worker.compression.concurrency, 3)
  assert.equal(worker.compression.cooldownUntil, cooldown.toISOString())
  assert.equal(worker.media, null)
  assert.equal(worker.ai, null)
})

test('tolerates malformed compression grants and stale heartbeats', async () => {
  addWorker({
    name: 'Malformed compression',
    grants: { modelId: 'not-media' },
    compressionGrants: { bad: true },
    compressionTasks: ['image.compress', 8],
    compressionConcurrency: 0,
    compressionHeartbeatAt: new Date(Date.now() - 60_000),
  })

  const response = await call('GET', '', ownerToken)
  const worker = response.body.workers[0]
  assert.deepEqual(worker.compression.grants, [])
  assert.deepEqual(worker.compression.advertisedTasks, ['image.compress'])
  assert.equal(worker.compression.concurrency, 1)
  assert.equal(worker.compression.online, false)
  assert.equal(worker.media, null)
  assert.equal(worker.ai, null)
})

test('exposes optional AI grants, heartbeat and concurrency without assuming grant fields', async () => {
  const recent = new Date(Date.now() - 30_000)
  const vision = addWorker({
    name: 'Vision worker',
    grants: [
      { task: 'image.ocr', modelId: 'local/reader', modelRevision: 'v2', extra: 'ignored' },
      { task: 'image.caption' },
      null,
      { task: 42, modelId: 'bad', modelRevision: 'bad' },
      { task: 'image.embedding', modelId: 'local/encoder', modelRevision: 'v1' },
    ],
    maxConcurrency: 4,
    lastSeenAt: recent,
  })
  const managed = addWorker({
    name: 'Managed OCR',
    managedKey: 'local:image.ocr',
    grants: [{ task: 'image.ocr', modelId: '', modelRevision: '' }],
    maxConcurrency: 1,
    lastSeenAt: new Date(Date.now() - 130_000),
  })

  const response = await call('GET', '', ownerToken)
  const visionWorker = response.body.workers.find((worker: Row) => worker.id === vision.id)
  assert.equal(visionWorker.managed, false)
  assert.deepEqual(visionWorker.ai.grants, [
    { task: 'image.ocr', modelId: 'local/reader', modelRevision: 'v2' },
    { task: 'image.caption', modelId: '', modelRevision: '' },
    { task: 'image.embedding', modelId: 'local/encoder', modelRevision: 'v1' },
  ])
  assert.equal(visionWorker.ai.heartbeatAt, recent.toISOString())
  assert.equal(visionWorker.ai.online, true)
  assert.equal(visionWorker.ai.concurrency, 4)
  assert.equal(visionWorker.media, null)
  assert.equal(visionWorker.compression, null)

  const managedWorker = response.body.workers.find((worker: Row) => worker.id === managed.id)
  assert.equal(managedWorker.managed, true)
  assert.deepEqual(managedWorker.ai.grants, [
    { task: 'image.ocr', modelId: '', modelRevision: '' },
  ])
  assert.equal(managedWorker.ai.online, false)
  assert.equal(managedWorker.ai.concurrency, 1)
})

test('includes safely available builtin status and hides unknown routes', async () => {
  const mediaState = mediaBuiltinStatus()
  const compressionState = compressionBuiltinStatus()
  const response = await call('GET', '', ownerToken)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.builtin.media, {
    online: mediaState.online,
    heartbeatAt: mediaState.lastSeenAt,
    onlineSince: mediaState.onlineSince,
    concurrency: mediaState.capacity,
    formats: [...mediaState.formats],
  })
  assert.deepEqual(response.body.builtin.compression, {
    concurrency: compressionState.capacity,
    online: compressionState.online,
    heartbeatAt: compressionState.lastSeenAt,
    advertisedTasks: [...compressionState.tasks],
  })
  assert.equal(Object.hasOwn(response.body.builtin, 'ai'), false)

  const unknown = await call('GET', '/unknown', ownerToken)
  assert.equal(unknown.status, 404)
  assert.deepEqual(unknown.body, { code: 'NOT_FOUND', message: 'Resource not found.' })

  const method = await call('POST', '', ownerToken)
  assert.equal(method.status, 404)
  assert.deepEqual(method.body, { code: 'NOT_FOUND', message: 'Resource not found.' })
})
