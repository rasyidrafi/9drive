import { afterAll, beforeAll, beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js') as typeof import('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const { requireAdmin, requireAuth } = require('../src/middleware/auth.middleware.js') as typeof import('../src/middleware/auth.middleware.js')
const { adminRouter, ownerMediaRouter } = require('../src/modules/media/admin.routes.js') as typeof import('../src/modules/media/admin.routes.js')
const { heartbeat } = require('../src/modules/media/auth.js') as typeof import('../src/modules/media/auth.js')

const owner = randomUUID()
const other = randomUUID()
const member = randomUUID()
const adminToken = signAccessToken({ sub: owner, sid: 'owner-session' })
const memberToken = signAccessToken({ sub: member, sid: 'member-session' })

const imageFormats = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif']
const videoFormats = ['video/mp4', 'video/quicktime', 'video/webm']

type Row = Record<string, any>
const workers = new Map<string, Row>()
const policies = new Map<string, Row>()
const jobs = new Map<string, Row>()
const files = new Map<string, Row>()
const upsertCalls: Row[] = []
const transactions: Row[] = []
const rawQueries: string[] = []
const faceBytes = new Map<string, bigint>()
const faceThumbnails: Row[] = []
const { installPeopleThumbnails } = require('../src/modules/media/people-thumbnails.js') as typeof import('../src/modules/media/people-thumbnails.js')
let wakeCount = 0

const policyDefaults = {
  imageEnabled: true, videoEnabled: true, imageRouting: 'external-only',
  videoRouting: 'external-only', backfillActive: false, backfillCursor: null,
}

function addWorker(over: Row = {}): Row {
  const row = {
    id: randomUUID(), userId: owner, name: 'External worker', status: 'active',
    grants: [{ task: 'image.thumbnail' }], mediaFormats: ['image/jpeg'], managedKey: null,
    mediaHeartbeatAt: new Date(), lastSeenAt: new Date(), mediaCapacity: 2, maxConcurrency: 2,
    credentialHash: 'credential-hash', createdAt: new Date(), ...over,
  }
  workers.set(row.id, row)
  return row
}

function addFile(over: Row = {}): Row {
  const row = { id: randomUUID(), userId: owner, name: 'photo.jpg', ...over }
  files.set(row.id, row)
  return row
}

function addJob(over: Row = {}): Row {
  const fileId = over.fileId ?? addFile().id
  if (!files.has(fileId)) files.set(fileId, { id: fileId, name: 'file.jpg' })
  const row = {
    id: randomUUID(), fileId, userId: owner, task: 'image.thumbnail', status: 'queued',
    attempt: 0, workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: null,
    outputKey: null, outputBytes: null, availableAt: new Date(), priority: 10,
    sourceVersion: 'a'.repeat(64), profileVersion: 1, updatedAt: new Date(), ...over,
  }
  jobs.set(row.id, row)
  return row
}

function pick(row: Row, select?: Row): Row {
  if (!select) return { ...row }
  const result: Row = {}
  for (const [key, spec] of Object.entries(select)) {
    if (spec === true) result[key] = row[key]
    else if (spec && typeof spec === 'object' && spec.select) {
      if (key === 'file') {
        const file = files.get(row.fileId)
        result.file = file ? pick(file, spec.select) : null
      } else result[key] = row[key] ? pick(row[key], spec.select) : null
    }
  }
  return result
}

function matches(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'status' && value?.in) return value.in.includes(row.status)
    if (key === 'attempt' && value && typeof value === 'object') {
      if (value.lt !== undefined && !(row.attempt < value.lt)) return false
      if (value.gte !== undefined && !(row.attempt >= value.gte)) return false
      return true
    }
    return row[key] === value
  })
}

function updateRows(rows: Map<string, Row>, where: Row, data: Row) {
  let count = 0
  for (const row of rows.values()) {
    if (!matches(row, where)) continue
    Object.assign(row, data, { updatedAt: new Date() })
    count++
  }
  return { count }
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000), revokedAt: null }))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => ({ role: where.id === member ? 'user' : 'admin', status: 'active' }))

Reflect.set(prisma.mediaPolicy, 'findUnique', async ({ where }: Row) => policies.get(where.userId) ?? null)
Reflect.set(prisma.mediaPolicy, 'upsert', async ({ where, create, update }: Row) => {
  upsertCalls.push({ where, create, update })
  const existing = policies.get(where.userId)
  if (existing) {
    Object.assign(existing, update)
    return { ...existing }
  }
  const row = { ...policyDefaults, ...create }
  policies.set(where.userId, row)
  return { ...row }
})

Reflect.set(prisma.registeredWorker, 'findMany', async ({ where, select, orderBy }: Row) => [...workers.values()]
  .filter(row => matches(row, where))
  .sort((a, b) => {
    if (orderBy?.[0]?.createdAt === 'desc') {
      const byDate = b.createdAt.getTime() - a.createdAt.getTime()
      if (byDate) return byDate
    }
    return b.id.localeCompare(a.id)
  })
  .map(row => pick(row, select)))

Reflect.set(prisma.registeredWorker, 'create', async ({ data, select }: Row) => {
  const row = {
    id: randomUUID(), status: 'pending', grants: [], mediaFormats: null, managedKey: null,
    mediaHeartbeatAt: null, lastSeenAt: null, mediaCapacity: 1, maxConcurrency: 1,
    credentialHash: null, createdAt: new Date(), ...data,
  }
  workers.set(row.id, row)
  return pick(row, select)
})

Reflect.set(prisma.mediaJob, 'groupBy', async ({ where, _count, _sum }: Row) => {
  assert.deepEqual(_count, { _all: true })
  if (_sum) assert.deepEqual(_sum, { outputBytes: true })
  const grouped = new Map<string, { count: number; bytes: number | null }>()
  for (const row of jobs.values()) {
    if (!matches(row, where)) continue
    const group = grouped.get(row.status) ?? { count: 0, bytes: null }
    group.count++
    if (row.outputBytes !== null && row.outputBytes !== undefined) {
      group.bytes = (group.bytes ?? 0) + Number(row.outputBytes)
    }
    grouped.set(row.status, group)
  }
  return [...grouped].map(([status, group]) => ({
    status, _count: { _all: group.count }, _sum: { outputBytes: group.bytes },
  }))
})

Reflect.set(prisma.mediaJob, 'findMany', async ({ where, select, orderBy, take, skip }: Row) => {
  let rows = [...jobs.values()].filter(row => matches(row, where))
  if (orderBy?.[0]?.updatedAt === 'desc') {
    rows = rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id))
  }
  const offset = typeof skip === 'number' ? skip : 0
  rows = typeof take === 'number' ? rows.slice(offset, offset + take) : rows.slice(offset)
  return rows.map(row => pick(row, select))
})

Reflect.set(prisma.mediaJob, 'count', async ({ where }: Row) =>
  [...jobs.values()].filter(row => matches(row, where)).length)

Reflect.set(prisma, '$queryRaw', async (_sql: TemplateStringsArray, ...params: unknown[]) => {
  const sql = _sql.join('?')
  if (sql.includes('ai_people_thumbnails') && (sql.includes('completed_at') || sql.includes('COUNT'))) {
    const [userId, limit, offset] = params as [string, number?, number?]
    const mine = faceThumbnails.filter(row => row.userId === userId)
    if (sql.includes('COUNT')) return [{ total: mine.length }]
    return mine
      .sort((a, b) => b.completedAt.getTime() - a.completedAt.getTime())
      .slice(offset ?? 0, (offset ?? 0) + (limit ?? 20))
      .map(row => ({ faceId: row.faceId, fileId: row.fileId, fileName: row.fileName, personName: row.personName, sizeBytes: row.sizeBytes, completedAt: row.completedAt }))
  }
  const [faceUserId, mediaUserId] = params as string[]
  assert.equal(faceUserId, mediaUserId)
  const sum = (task: string) => [...jobs.values()].filter(row => row.userId === mediaUserId && row.task === task)
    .reduce((total, row) => total + BigInt(row.outputBytes ?? 0), 0n).toString()
  return [{ images: sum('image.thumbnail'), videos: sum('video.thumbnail'), faces: (faceBytes.get(faceUserId) ?? 0n).toString() }]
})

Reflect.set(prisma.mediaJob, 'updateMany', async ({ where, data }: Row) => updateRows(jobs, where, data))

Reflect.set(prisma, '$transaction', async (run: (tx: Row) => Promise<unknown>, options: Row) => {
  const locked = new Set<string>()
  transactions.push({ options })
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim()
      rawQueries.push(sql)
      if (sql === 'SELECT id FROM workers WHERE id = ? AND user_id = ? FOR UPDATE') {
        const [id, userId] = params as string[]
        const row = workers.get(id)
        if (!row || row.userId !== userId) return []
        locked.add(row.id)
        return [{ id: row.id }]
      }
      throw new Error(`Unexpected raw query: ${sql}`)
    },
    registeredWorker: {
      findFirst: async ({ where, select }: Row) => {
        const row = [...workers.values()].find(candidate => matches(candidate, where))
        return row ? pick(row, select) : null
      },
      update: async ({ where, data }: Row) => {
        const row = [...workers.values()].find(candidate => matches(candidate, where))
        assert.ok(row, 'worker exists')
        assert.ok(locked.has(row.id), 'worker row is locked before mutation')
        Object.assign(row, data)
        return pick(row)
      },
    },
    mediaJob: {
      updateMany: async ({ where, data }: Row) => {
        assert.ok(where.workerId && locked.has(where.workerId), 'worker row is locked before releasing leases')
        return updateRows(jobs, where, data)
      },
    },
  }
  return run(tx)
})

let base: string
let server: ReturnType<ReturnType<typeof express>['listen']>
beforeAll(async () => {
  const app = express()
  app.use(express.json())
  app.use('/system/media', requireAuth, requireAdmin, adminRouter)
  app.use('/me/media', requireAuth, ownerMediaRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/system/media`
})
beforeEach(() => {
  workers.clear(); policies.clear(); jobs.clear(); files.clear()
  faceBytes.clear(); faceThumbnails.length = 0; wakeCount = 0
  installPeopleThumbnails({ enabled: async userId => userId === owner, generateMissing: () => { wakeCount++ } })
  upsertCalls.length = 0; transactions.length = 0; rawQueries.length = 0
})
afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))

async function call(method: string, path: string, data?: unknown, token: string | null = adminToken) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const body = response.status === 204 ? null : await response.json() as any
  return { status: response.status, body, cache: response.headers.get('cache-control') }
}

test('admin routes are protected by the mounted auth and admin middleware', async () => {
  assert.equal((await call('GET', '/overview', undefined, null)).status, 401)
  assert.equal((await call('GET', '/overview', undefined, 'not-a-token')).status, 401)
  const forbidden = await call('GET', '/overview', undefined, memberToken)
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body.code, 'ADMIN_REQUIRED')
  const ok = await call('GET', '/overview')
  assert.equal(ok.status, 200)
  assert.equal(ok.cache, 'private, no-store')
})

test('owner media routes isolate member settings and workers and exclude admin actions', async () => {
  const ownerBase = base.replace('/system/media', '/me/media')
  async function request(method: string, path: string, data?: unknown, token: string | null = memberToken) {
    return fetch(`${ownerBase}${path}`, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    })
  }
  const foreign = addWorker({ userId: owner })
  const own = addWorker({ userId: member })
  assert.equal((await request('GET', '/overview', undefined, null)).status, 401)
  const overview = await request('GET', '/overview')
  assert.equal(overview.status, 200)
  const body = await overview.json() as Row
  assert.deepEqual(body.workers.map((worker: Row) => worker.id), [own.id])
  assert.equal(body.faceThumbnailsEnabled, false)
  assert.equal((await request('PATCH', `/workers/${foreign.id}`, { status: 'paused' })).status, 404)
  assert.equal((await request('PATCH', `/workers/${own.id}`, { status: 'paused' })).status, 204)
  assert.equal((await request('PATCH', '/policy', { imageRouting: 'external-only' })).status, 204)
  assert.equal(policies.get(member)?.imageRouting, 'external-only')
  assert.equal((await request('POST', '/workers', { trusted: true, name: 'Member worker', tasks: ['image.thumbnail'], maxConcurrency: 1 })).status, 201)
  assert.equal((await request('POST', '/backfill', {})).status, 404)
  assert.equal((await request('POST', '/retry', {})).status, 404)
})

test('overview returns policy defaults and managed metadata with scoped workers and jobs', async () => {
  await assert.rejects(heartbeat({ worker: { id: 'builtin', userId: null }, capacity: 3, formats: ['image/png', 'video/mp4'] }), { code: 'MEDIA_AUTH_INVALID' })
  const empty = await call('GET', '/overview')
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.body.policy, {
    imageEnabled: true, videoEnabled: true, imageRouting: 'external-only',
    videoRouting: 'external-only', backfillActive: false,
  })
  assert.equal(Object.hasOwn(empty.body, 'builtin'), false)
  assert.deepEqual(empty.body.workers, [])
  assert.deepEqual(empty.body.counts, {})
  assert.equal(empty.body.outputBytes, 0)
  assert.deepEqual(empty.body.thumbnailBytes, { images: '0', videos: '0', faces: '0', total: '0' })
  assert.equal(empty.body.faceThumbnailsEnabled, true)
  assert.deepEqual(empty.body.jobs, [])

  policies.set(owner, {
    userId: owner, imageEnabled: false, videoEnabled: true,
    imageRouting: 'external-only', videoRouting: 'external-only', backfillActive: true, backfillCursor: 'cursor',
  })
  policies.set(other, { ...policyDefaults, userId: other, imageEnabled: false, imageRouting: 'external-only' })
  const fresh = new Date(Date.now() - 1_000)
  const stale = new Date(Date.now() - 60_000)
  const online = addWorker({
    name: 'Online', mediaFormats: ['image/png', 'image/jpeg'], grants: [{ task: 'image.thumbnail' }],
    mediaHeartbeatAt: fresh, lastSeenAt: new Date(Date.now() - 3_600_000), mediaCapacity: 5, maxConcurrency: 3,
  })
  const paused = addWorker({
    name: 'Paused', status: 'paused', mediaFormats: ['video/mp4'], grants: [{ task: 'video.thumbnail' }],
    mediaHeartbeatAt: fresh, mediaCapacity: 1, maxConcurrency: 4,
  })
  const staleWorker = addWorker({ name: 'Stale', mediaHeartbeatAt: stale })
  addWorker({ name: 'No formats', mediaFormats: null })
  addWorker({ name: 'Unknown grant', mediaFormats: ['image/png'], grants: [{ task: 'future.unknown.task', modelId: 'm' }] })
  addWorker({ name: 'Mixed grant', mediaFormats: ['image/png'], grants: [{ task: 'image.thumbnail' }, { task: 'image.classification' }] })
  addWorker({ name: 'Managed', managedKey: 'local:image.thumbnail', mediaFormats: ['image/png'] })
  addWorker({ name: 'Foreign', userId: other })

  const firstFile = addFile({ name: 'first.jpg' })
  const secondFile = addFile({ name: 'second.jpg' })
  const older = addJob({ fileId: firstFile.id, status: 'completed', outputBytes: 123, updatedAt: new Date('2026-01-01T00:00:00Z') })
  const newer = addJob({ fileId: secondFile.id, status: 'failed', errorCode: 'RENDER_FAILED', workerId: online.id, updatedAt: new Date('2026-01-02T00:00:00Z') })
  addJob({ userId: other, status: 'completed', outputBytes: 999, updatedAt: new Date('2026-01-03T00:00:00Z') })

  const { status, body, cache } = await call('GET', '/overview')
  assert.equal(status, 200)
  assert.equal(cache, 'private, no-store')
  assert.deepEqual(body.policy, {
    imageEnabled: false, videoEnabled: true, imageRouting: 'external-only',
    videoRouting: 'external-only', backfillActive: true,
  })
  const byId = new Map<string, Row>(body.workers.map((worker: Row) => [worker.id, worker]))
  assert.deepEqual([...byId.keys()].sort(), [online.id, paused.id, staleWorker.id].sort())
  assert.deepEqual(byId.get(online.id), {
    id: online.id, name: 'Online', status: 'active', online: true,
    grants: [{ task: 'image.thumbnail' }], lastSeenAt: fresh.toISOString(), capacity: 3,
    formats: ['image/png', 'image/jpeg'],
  })
  assert.equal(byId.get(paused.id)!.online, false)
  assert.equal(byId.get(paused.id)!.capacity, 1)
  assert.deepEqual(byId.get(paused.id)!.formats, ['video/mp4'])
  assert.equal(byId.get(staleWorker.id)!.online, false)
  for (const worker of body.workers) {
    assert.deepEqual(Object.keys(worker).sort(), ['capacity', 'formats', 'grants', 'id', 'lastSeenAt', 'name', 'online', 'status'])
  }

  assert.deepEqual(body.counts, { completed: 1, failed: 1 })
  assert.equal(body.outputBytes, 123)
  assert.deepEqual(body.thumbnailBytes, { images: '123', videos: '0', faces: '0', total: '123' })
  assert.deepEqual(body.jobs, [
    {
      id: newer.id, task: 'image.thumbnail', status: 'failed', fileId: secondFile.id,
      fileName: 'second.jpg', attempt: 0, workerId: online.id, errorCode: 'RENDER_FAILED',
      updatedAt: '2026-01-02T00:00:00.000Z',
    },
    {
      id: older.id, task: 'image.thumbnail', status: 'completed', fileId: firstFile.id,
      fileName: 'first.jpg', attempt: 0, workerId: null, errorCode: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
  ])
})

test('thumbnail breakdown uses owner bytes and sums as integers without losing precision', async () => {
  addJob({ task: 'image.thumbnail', outputBytes: 100 })
  addJob({ task: 'video.thumbnail', outputBytes: 200 })
  addJob({ userId: other, outputBytes: 999 })
  faceBytes.set(owner, 9007199254740993n)
  faceBytes.set(other, 500n)
  const result = await call('GET', '/overview')
  assert.deepEqual(result.body.thumbnailBytes, {
    images: '100', videos: '200', faces: '9007199254740993', total: '9007199254741293',
  })
  assert.equal(result.body.outputBytes, 300)
})

test('PATCH policy validates only the four non-backfill fields and merges partial updates', async () => {
  assert.equal((await call('PATCH', '/policy', { imageRouting: 'sometimes' })).status, 400)
  assert.equal((await call('PATCH', '/policy', { backfillActive: true })).status, 400)
  assert.equal((await call('PATCH', '/policy', { backfillCursor: 'cursor' })).status, 400)
  assert.equal((await call('PATCH', '/policy', { imageEnabled: 'no' })).status, 400)
  assert.equal((await call('PATCH', '/policy', { videoEnabled: true, extra: 1 })).status, 400)
  assert.equal(upsertCalls.length, 0)

  const created = await call('PATCH', '/policy', { imageEnabled: false, videoRouting: 'external-only' })
  assert.equal(created.status, 204)
  assert.equal(created.body, null)
  const row = policies.get(owner)!
  assert.equal(row.imageEnabled, false)
  assert.equal(row.videoEnabled, true)
  assert.equal(row.imageRouting, 'external-only')
  assert.equal(row.videoRouting, 'external-only')
  assert.equal(row.backfillActive, false)
  assert.equal(row.backfillCursor, null)

  row.backfillActive = true
  row.backfillCursor = 'keep-me'
  for (const imageRouting of ['any', 'prefer-external', 'built-in-only']) {
    assert.equal((await call('PATCH', '/policy', { imageRouting })).status, 400)
  }
  const patched = await call('PATCH', '/policy', { imageRouting: 'external-only', videoEnabled: false })
  assert.equal(patched.status, 204)
  assert.deepEqual(policies.get(owner), { ...row, imageRouting: 'external-only', videoEnabled: false })
  assert.equal(policies.get(owner)!.backfillActive, true)
  assert.equal(policies.get(owner)!.backfillCursor, 'keep-me')
  assert.equal(policies.has(other), false)
})

test('POST backfill starts a fresh owner checkpoint and rejects extra fields', async () => {
  policies.set(owner, {
    ...policyDefaults, userId: owner, imageRouting: 'external-only',
    backfillActive: false, backfillCursor: 'old-cursor',
  })
  const invalid = await call('POST', '/backfill', { cursor: 'old-cursor' })
  assert.equal(invalid.status, 400)
  assert.equal(wakeCount, 0)
  assert.equal(policies.get(owner)!.backfillActive, false)
  assert.equal(policies.get(owner)!.backfillCursor, 'old-cursor')

  const started = await call('POST', '/backfill', {})
  assert.equal(wakeCount, 1)
  assert.equal(started.status, 204)
  assert.equal(started.body, null)
  assert.equal(policies.get(owner)!.backfillActive, true)
  assert.equal(policies.get(owner)!.backfillCursor, null)
  assert.equal(policies.get(owner)!.imageRouting, 'external-only')

  policies.delete(owner)
  const fresh = await call('POST', '/backfill')
  assert.equal(fresh.status, 204)
  assert.equal(policies.get(owner)!.backfillActive, true)
  assert.equal(policies.get(owner)!.backfillCursor, null)
  assert.equal(policies.get(owner)!.imageEnabled, true)
})

test('GET /jobs paginates newest-updated jobs with task and status filters', async () => {
  const start = Date.parse('2026-03-01T00:00:00.000Z')
  for (let index = 0; index < 85; index++) {
    addJob({
      task: index % 2 ? 'video.thumbnail' : 'image.thumbnail',
      status: index % 3 === 0 ? 'queued' : index % 3 === 1 ? 'completed' : 'failed',
      updatedAt: new Date(start + index * 1000),
    })
  }
  addJob({ userId: other, status: 'failed', updatedAt: new Date(start + 999_000) })

  const first = await call('GET', '/jobs?page=1')
  assert.equal(first.status, 200)
  assert.equal(first.body.jobs.length, 40)
  assert.equal(first.body.total, 85)
  assert.equal(first.body.page, 1)
  assert.equal(first.body.jobs[0].updatedAt, new Date(start + 84_000).toISOString())
  assert.deepEqual(first.body.counts, { queued: 29, completed: 28, failed: 28 })

  const videos = await call('GET', '/jobs?task=video.thumbnail&page=1')
  assert.equal(videos.body.total, 42)
  assert.ok(videos.body.jobs.every((job: Row) => job.task === 'video.thumbnail'))

  const failed = await call('GET', '/jobs?status=failed&page=2')
  assert.equal(failed.body.total, 28)
  assert.equal(failed.body.page, 1)
  assert.equal(failed.body.jobs.length, 28)
  assert.ok(failed.body.jobs.every((job: Row) => job.status === 'failed'))

  const clamped = await call('GET', '/jobs?page=9')
  assert.equal(clamped.body.page, 3)
  assert.equal(clamped.body.jobs.length, 5)

  assert.equal((await call('GET', '/jobs?page=0')).status, 400)
  assert.equal((await call('GET', '/jobs?status=bogus')).status, 400)
  assert.equal((await call('GET', '/jobs?task=bogus')).status, 400)
  assert.equal((await call('GET', '/jobs?extra=1')).status, 400)
})

test('GET /face-thumbnails lists recent face thumbnails for the owner only', async () => {
  const start = Date.parse('2026-03-01T00:00:00.000Z')
  faceThumbnails.push(
    { userId: other, faceId: 'f-other', fileId: 'file-other', fileName: 'other.jpg', personName: 'Other', sizeBytes: 300, completedAt: new Date(start + 3000) },
    { userId: owner, faceId: 'f-old', fileId: 'file-old', fileName: 'old.jpg', personName: null, sizeBytes: 100, completedAt: new Date(start + 1000) },
    { userId: owner, faceId: 'f-new', fileId: 'file-new', fileName: 'new.jpg', personName: 'Ada', sizeBytes: 200, completedAt: new Date(start + 2000) },
  )

  const response = await call('GET', '/face-thumbnails')
  assert.equal(response.status, 200)
  assert.equal(response.body.total, 2)
  assert.equal(response.body.page, 1)
  assert.deepEqual(response.body.thumbnails.map((row: Row) => row.faceId), ['f-new', 'f-old'])
  assert.equal(response.body.thumbnails[0].personName, 'Ada')
  assert.equal(response.body.thumbnails[0].sizeBytes, '200')
  assert.equal(response.body.thumbnails[1].personName, null)
  assert.equal((await call('GET', '/face-thumbnails', undefined, null)).status, 401)
})

test('GET /face-thumbnails pages newest first in pages of 20 and validates the page', async () => {
  const start = Date.parse('2026-03-01T00:00:00.000Z')
  for (let index = 0; index < 22; index++) {
    faceThumbnails.push({
      userId: owner, faceId: `f-${index}`, fileId: `file-${index}`, fileName: `${index}.jpg`,
      personName: null, sizeBytes: 100 + index, completedAt: new Date(start + index * 1000),
    })
  }

  const first = await call('GET', '/face-thumbnails')
  assert.equal(first.status, 200)
  assert.equal(first.body.total, 22)
  assert.equal(first.body.page, 1)
  assert.equal(first.body.thumbnails.length, 20)
  assert.equal(first.body.thumbnails[0].faceId, 'f-21')

  const second = await call('GET', '/face-thumbnails?page=2')
  assert.equal(second.status, 200)
  assert.equal(second.body.page, 2)
  assert.deepEqual(second.body.thumbnails.map((row: Row) => row.faceId), ['f-1', 'f-0'])

  const clamped = await call('GET', '/face-thumbnails?page=99')
  assert.equal(clamped.status, 200)
  assert.equal(clamped.body.page, 2)
  assert.equal(clamped.body.thumbnails.length, 2)

  assert.equal((await call('GET', '/face-thumbnails?page=0')).status, 400)
  assert.equal((await call('GET', '/face-thumbnails?page=bogus')).status, 400)
  assert.equal((await call('GET', '/face-thumbnails?extra=1')).status, 400)
})

test('POST retry requeues only failed jobs for the owner and validates an empty body', async () => {
  const failed = addJob({
    status: 'failed', attempt: 3, priority: 50, workerId: 'worker', leaseHash: 'hash',
    leaseExpiresAt: new Date(), errorCode: 'RENDER_FAILED', outputKey: 'old-key', outputBytes: 99,
  })
  const completed = addJob({ status: 'completed', attempt: 1, outputKey: 'key', outputBytes: 10 })
  const foreign = addJob({ status: 'failed', userId: other, attempt: 2 })

  assert.equal((await call('POST', '/retry', { status: 'failed' })).status, 400)
  assert.equal(failed.status, 'failed')

  const before = Date.now()
  const retried = await call('POST', '/retry', {})
  assert.equal(retried.status, 204)
  assert.equal(retried.body, null)
  assert.equal(failed.status, 'queued')
  assert.equal(failed.attempt, 0)
  assert.equal(failed.priority, 50)
  assert.equal(failed.workerId, null)
  assert.equal(failed.leaseHash, null)
  assert.equal(failed.leaseExpiresAt, null)
  assert.equal(failed.errorCode, null)
  assert.equal(failed.outputKey, null)
  assert.equal(failed.outputBytes, null)
  assert.ok(failed.availableAt instanceof Date && failed.availableAt.getTime() >= before)
  assert.equal(completed.status, 'completed')
  assert.equal(completed.outputKey, 'key')
  assert.equal(foreign.status, 'failed')
  assert.equal(foreign.attempt, 2)
})

test('POST workers creates an active external worker with a one-time credential and all granted formats', async () => {
  const created = await call('POST', '/workers', { trusted: true, name: '  Desk worker  ', tasks: ['image.thumbnail'], maxConcurrency: 2 })
  assert.equal(created.status, 201)
  assert.equal(created.cache, 'private, no-store')
  assert.deepEqual(Object.keys(created.body).sort(), ['token', 'worker'])
  assert.deepEqual(Object.keys(created.body.worker).sort(), ['id', 'name'])
  assert.equal(created.body.worker.name, 'Desk worker')
  const token = created.body.token as string
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  const row = workers.get(created.body.worker.id)!
  assert.equal(row.userId, owner)
  assert.equal(row.name, 'Desk worker')
  assert.equal(row.status, 'active')
  assert.equal(row.managedKey, null)
  assert.equal(row.maxConcurrency, 2)
  assert.equal(row.mediaCapacity, 2)
  assert.deepEqual(row.grants, [{ task: 'image.thumbnail' }])
  assert.deepEqual(row.mediaFormats, imageFormats)
  assert.equal(row.credentialHash, createHash('sha256').update(token).digest('hex'))
  assert.ok(!JSON.stringify(row).includes(token))

  const video = await call('POST', '/workers', { trusted: true, name: 'Video desk', tasks: ['video.thumbnail'], maxConcurrency: 1 })
  assert.equal(video.status, 201)
  assert.deepEqual(workers.get(video.body.worker.id)!.mediaFormats, videoFormats)
  assert.deepEqual(workers.get(video.body.worker.id)!.grants, [{ task: 'video.thumbnail' }])

  const both = await call('POST', '/workers', { trusted: true,
    name: 'Both desk', tasks: ['video.thumbnail', 'image.thumbnail'], maxConcurrency: 8,
  })
  assert.equal(both.status, 201)
  assert.deepEqual(workers.get(both.body.worker.id)!.mediaFormats, [...imageFormats, ...videoFormats])
  assert.deepEqual(workers.get(both.body.worker.id)!.grants, [
    { task: 'video.thumbnail' }, { task: 'image.thumbnail' },
  ])

  const count = workers.size
  for (const body of [
    { name: 'Missing trust', tasks: ['image.thumbnail'], maxConcurrency: 1 },
    { trusted: true, name: ' ', tasks: ['image.thumbnail'], maxConcurrency: 1 },
    { trusted: true, name: 'x'.repeat(81), tasks: ['image.thumbnail'], maxConcurrency: 1 },
    { trusted: true, name: 'Bad', tasks: [], maxConcurrency: 1 },
    { trusted: true, name: 'Bad', tasks: ['image.classification'], maxConcurrency: 1 },
    { trusted: true, name: 'Bad', tasks: ['future.unknown'], maxConcurrency: 1 },
    { trusted: true, name: 'Bad', tasks: ['image.thumbnail', 'image.thumbnail'], maxConcurrency: 1 },
    { trusted: true, name: 'Bad', tasks: 'image.thumbnail', maxConcurrency: 1 },
    { trusted: true, name: 'Bad', tasks: ['image.thumbnail'], maxConcurrency: 0 },
    { trusted: true, name: 'Bad', tasks: ['image.thumbnail'], maxConcurrency: 9 },
    { trusted: true, name: 'Bad', tasks: ['image.thumbnail'], maxConcurrency: 1.5 },
    { trusted: true, name: 'Bad', tasks: ['image.thumbnail'], maxConcurrency: '2' },
    { trusted: true, name: 'Bad', tasks: ['image.thumbnail'], maxConcurrency: 1, approved: true },
  ]) {
    const response = await call('POST', '/workers', body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, 'VALIDATION_ERROR')
  }
  assert.equal(workers.size, count, 'invalid registrations create no rows')
})

test('PATCH worker pause and revoke releases leases transactionally and resets media heartbeat', async () => {
  const worker = addWorker({
    name: 'Release worker', credentialHash: 'keep-hash', mediaCapacity: 2, maxConcurrency: 2,
    mediaHeartbeatAt: new Date(), lastSeenAt: new Date(),
  })
  const otherWorker = addWorker({ name: 'Other worker' })
  const first = addJob({ status: 'leased', attempt: 1, workerId: worker.id, leaseHash: 'lease-1', leaseExpiresAt: new Date(), priority: 100 })
  const exhausted = addJob({ status: 'leased', attempt: 3, workerId: worker.id, leaseHash: 'lease-3', leaseExpiresAt: new Date() })
  const otherLease = addJob({ status: 'leased', attempt: 1, workerId: otherWorker.id, leaseHash: 'other', leaseExpiresAt: new Date() })
  const completed = addJob({ status: 'completed', attempt: 2, workerId: worker.id })
  const queued = addJob({ status: 'queued', attempt: 0 })

  const paused = await call('PATCH', `/workers/${worker.id}`, { status: 'paused' })
  assert.equal(paused.status, 204)
  assert.equal(paused.body, null)
  assert.equal(transactions.length, 1)
  assert.equal(transactions[0].options.isolationLevel, 'ReadCommitted')
  assert.deepEqual(rawQueries, ['SELECT id FROM workers WHERE id = ? AND user_id = ? FOR UPDATE'])
  assert.equal(worker.status, 'paused')
  assert.equal(worker.mediaHeartbeatAt, null)
  assert.equal(worker.credentialHash, 'keep-hash')
  assert.equal(first.status, 'queued')
  assert.equal(first.attempt, 1)
  assert.equal(first.priority, 100)
  assert.equal(first.workerId, null)
  assert.equal(first.leaseHash, null)
  assert.equal(first.leaseExpiresAt, null)
  assert.equal(first.errorCode, null)
  assert.ok(first.availableAt instanceof Date)
  assert.equal(exhausted.status, 'failed')
  assert.equal(exhausted.attempt, 3)
  assert.equal(exhausted.errorCode, 'WORKER_PAUSED')
  assert.equal(exhausted.workerId, null)
  assert.equal(exhausted.leaseHash, null)
  assert.equal(otherLease.status, 'leased')
  assert.equal(otherLease.workerId, otherWorker.id)
  assert.equal(completed.status, 'completed')
  assert.equal(queued.status, 'queued')

  const resumed = await call('PATCH', `/workers/${worker.id}`, { status: 'active' })
  assert.equal(resumed.status, 204)
  assert.equal(worker.status, 'active')
  assert.equal(worker.mediaHeartbeatAt, null)
  assert.equal(worker.credentialHash, 'keep-hash')
  assert.equal(first.status, 'queued')

  const renewedLease = addJob({ status: 'leased', attempt: 1, workerId: worker.id, leaseHash: 'lease-again', leaseExpiresAt: new Date() })
  const revoked = await call('PATCH', `/workers/${worker.id}`, { status: 'revoked' })
  assert.equal(revoked.status, 204)
  assert.equal(worker.status, 'revoked')
  assert.equal(worker.credentialHash, null)
  assert.equal(worker.mediaHeartbeatAt, null)
  assert.equal(renewedLease.status, 'queued')
  assert.equal(renewedLease.workerId, null)
  assert.equal(renewedLease.leaseHash, null)

  const lateLease = addJob({ status: 'leased', attempt: 1, workerId: worker.id, leaseHash: 'late', leaseExpiresAt: new Date() })
  const again = await call('PATCH', `/workers/${worker.id}`, { status: 'revoked' })
  assert.equal(again.status, 204)
  assert.equal(worker.status, 'revoked')
  assert.equal(lateLease.status, 'queued')

  const conflict = await call('PATCH', `/workers/${worker.id}`, { status: 'active' })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'MEDIA_WORKER_STATUS_CONFLICT')
  assert.equal(worker.status, 'revoked')
})

test('PATCH worker refuses non-media, mixed-grant, managed, foreign, malformed, and unknown workers without mutation', async () => {
  const unknownGrant = addWorker({
    name: 'Unknown AI grants', mediaFormats: null, status: 'active',
    grants: [{ task: 'future.unknown.task', modelId: 'm', modelRevision: 'v' }],
    credentialHash: 'unknown-hash',
  })
  const unknownWithFormats = addWorker({
    name: 'Unknown grant with formats', mediaFormats: ['image/jpeg'], status: 'active',
    grants: [{ task: 'future.unknown.task' }], credentialHash: 'unknown-hash-2',
  })
  const mixed = addWorker({
    name: 'Mixed', mediaFormats: ['image/jpeg'], status: 'active',
    grants: [{ task: 'image.thumbnail' }, { task: 'image.classification' }],
  })
  const managed = addWorker({
    name: 'Managed', mediaFormats: ['image/jpeg'], status: 'active', managedKey: 'local:image.thumbnail',
  })
  const foreign = addWorker({ name: 'Foreign', mediaFormats: ['image/jpeg'], status: 'active', userId: other })
  const before = new Map([unknownGrant, unknownWithFormats, mixed, managed, foreign].map(row => [row.id, { ...row }]))

  for (const row of [unknownGrant, unknownWithFormats, mixed, managed, foreign, { id: randomUUID(), status: 'active' }]) {
    const response = await call('PATCH', `/workers/${row.id}`, { status: 'paused' })
    assert.equal(response.status, 404, row.name ?? row.id)
    assert.equal(response.body.code, 'MEDIA_WORKER_NOT_FOUND')
  }
  for (const [id, original] of before) {
    const row = workers.get(id)!
    assert.equal(row.status, original.status)
    assert.deepEqual(row.grants, original.grants)
    assert.equal(row.credentialHash, original.credentialHash)
    assert.equal(row.mediaHeartbeatAt?.getTime(), original.mediaHeartbeatAt?.getTime())
  }
  assert.equal(transactions.length, 6)
  assert.equal(jobs.size, 0)

  const media = addWorker({ name: 'Valid media' })
  assert.equal((await call('PATCH', `/workers/${media.id}`, { status: 'pending' })).status, 400)
  assert.equal((await call('PATCH', `/workers/${media.id}`, { status: 'active', extra: 1 })).status, 400)
  assert.equal(media.status, 'active')
})


test('manual regeneration is per thumbnail, owner scoped and cannot reset an active lease', async () => {
  const one = addJob({ status: 'failed', attempt: 3, errorCode: 'RENDER_FAILED' })
  const other = addJob({ status: 'failed', attempt: 3 })
  const active = addJob({ status: 'leased' })
  const done = addJob({ status: 'completed', outputKey: 'previous' })
  const foreign = addJob({ status: 'failed', userId: randomUUID() })
  for (const row of [one, done]) {
    assert.equal((await call('POST', '/retry', { jobId: row.id })).status, 204)
    assert.equal(row.status, 'queued')
    assert.equal(row.attempt, 0)
    assert.equal(row.outputKey, null)
    assert.equal(row.errorCode, null)
  }
  for (const row of [foreign, active, one]) assert.equal((await call('POST', '/retry', { jobId: row.id })).status, 409)
  assert.equal(other.status, 'failed')
  assert.equal(active.status, 'leased')
})
