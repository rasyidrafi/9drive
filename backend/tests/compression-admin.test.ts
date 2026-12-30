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
const { HttpError } = require('../src/utils/http-error.js') as typeof import('../src/utils/http-error.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const { compressionRouter, createCompressionRouter } = require('../src/modules/compression/admin.routes.js') as typeof import('../src/modules/compression/admin.routes.js')

type Row = Record<string, any>
type WorkerRow = { id: string; name: string; tasks: string[]; online: boolean; paused: boolean; [key: string]: any }
type JobRow = {
  id: string; userId: string; fileId: string; fileName: string; fileUserId: string
  task: string; status: string; mimeType: string; outputMime: string | null
  originalBytes: bigint; outputBytes: bigint | null; expiresAt: Date | null
  errorCode: string | null; createdAt: Date; updatedAt?: Date
}

const ownerId = randomUUID()
const adminId = randomUUID()
const otherId = randomUUID()
const inactiveId = randomUUID()
const ownerToken = signAccessToken({ sub: ownerId, sid: randomUUID() })
const adminToken = signAccessToken({ sub: adminId, sid: randomUUID() })
const otherToken = signAccessToken({ sub: otherId, sid: randomUUID() })
const inactiveToken = signAccessToken({ sub: inactiveId, sid: randomUUID() })

const users = new Map<string, { role: string; status: string }>([
  [ownerId, { role: 'user', status: 'active' }],
  [adminId, { role: 'admin', status: 'active' }],
  [otherId, { role: 'user', status: 'active' }],
  [inactiveId, { role: 'user', status: 'disabled' }],
])
const policies = new Map<string, Row>()
const jobs = new Map<string, JobRow>()
const policyUpserts: Row[] = []
const jobFindCalls: Row[] = []
let workerRows: WorkerRow[] = []
let queueResult = { queued: 0, skipped: 0 }
let decideError: unknown = null

const calls = {
  listWorkers: [] as unknown[],
  register: [] as unknown[],
  manage: [] as unknown[],
  queueManual: [] as unknown[],
  decide: [] as unknown[],
}

function addJob(over: Partial<JobRow> = {}): JobRow {
  const id = over.id ?? randomUUID()
  const row: JobRow = {
    id,
    userId: over.userId ?? ownerId,
    fileId: over.fileId ?? randomUUID(),
    fileName: over.fileName ?? 'photo.jpg',
    fileUserId: over.fileUserId ?? over.userId ?? ownerId,
    task: over.task ?? 'image.compress',
    status: over.status ?? 'queued',
    mimeType: over.mimeType ?? 'image/jpeg',
    outputMime: over.outputMime ?? null,
    originalBytes: over.originalBytes ?? 1000n,
    outputBytes: over.outputBytes ?? null,
    expiresAt: over.expiresAt ?? null,
    errorCode: over.errorCode ?? null,
    createdAt: over.createdAt ?? new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: over.updatedAt,
  }
  jobs.set(id, row)
  return row
}

function addPolicy(userId: string, over: Row = {}) {
  const row = { userId, automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review', ...over }
  policies.set(userId, row)
  return row
}

function matchesJob(row: JobRow, where: Row = {}): boolean {
  if (where.userId !== undefined && row.userId !== where.userId) return false
  if (where.status !== undefined && row.status !== where.status) return false
  if (typeof where.task === 'string' && row.task !== where.task) return false
  if (where.task?.in && !where.task.in.includes(row.task)) return false
  if (where.file?.userId !== undefined && row.fileUserId !== where.file.userId) return false
  if (where.outputBytes?.not === null && row.outputBytes === null) return false
  if (where.OR) {
    if (!where.OR.some((clause: Row) => {
      const stamp = clause.updatedAt ?? clause.createdAt
      const actual = clause.updatedAt ? (row.updatedAt ?? row.createdAt) : row.createdAt
      if (stamp?.lt) {
        if (!(actual.getTime() < new Date(stamp.lt).getTime())) return false
      } else if (stamp) {
        if (actual.getTime() !== new Date(stamp).getTime()) return false
      }
      if (clause.id?.lt !== undefined) {
        const id = String(clause.id.lt)
        if (!(row.id < id)) return false
      }
      return true
    })) return false
  }
  return true
}

function sortNewestFirst(a: JobRow, b: JobRow) {
  return b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
}

function compareValues(a: unknown, b: unknown) {
  const av = a instanceof Date ? a.getTime() : a
  const bv = b instanceof Date ? b.getTime() : b
  if (typeof av === 'number' && typeof bv === 'number') return av - bv
  const as = String(av ?? '')
  const bs = String(bv ?? '')
  return as < bs ? -1 : as > bs ? 1 : 0
}

function sortByOrder(rows: JobRow[], orderBy: Row) {
  const rules = (Array.isArray(orderBy) ? orderBy : [orderBy]).filter(Boolean)
  if (!rules.length) return [...rows].sort(sortNewestFirst)
  return [...rows].sort((a, b) => {
    for (const rule of rules) {
      for (const [field, direction] of Object.entries(rule)) {
        const av = field === 'updatedAt' ? (a.updatedAt ?? a.createdAt) : (a as Row)[field]
        const bv = field === 'updatedAt' ? (b.updatedAt ?? b.createdAt) : (b as Row)[field]
        const compared = compareValues(av, bv)
        if (compared) return direction === 'desc' ? -compared : compared
      }
    }
    return sortNewestFirst(a, b)
  })
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({
  expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
}))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => {
  const row = users.get(where.id)
  return row ? { ...row } : null
})

Reflect.set(prisma.compressionPolicy, 'findUnique', async ({ where, select }: Row) => {
  const row = policies.get(where.userId)
  if (!row) return null
  if (select?.routing) return { routing: row.routing }
  return select ? { automatic: row.automatic, imageMiB: row.imageMiB, videoMiB: row.videoMiB, mode: row.mode } : { ...row }
})
Reflect.set(prisma.compressionPolicy, 'upsert', async ({ where, create, update }: Row) => {
  policyUpserts.push({ where, create, update })
  const existing = policies.get(where.userId)
  const row = existing ? { ...existing, ...update } : { ...create }
  policies.set(where.userId, row)
  return { automatic: row.automatic, imageMiB: row.imageMiB, videoMiB: row.videoMiB, mode: row.mode }
})

Reflect.set(prisma.compressionJob, 'findMany', async ({ where, take, skip, orderBy }: Row) => {
  jobFindCalls.push({ where, take, skip, orderBy })
  const matched = sortByOrder([...jobs.values()].filter(row => matchesJob(row, where)), orderBy)
  const offset = typeof skip === 'number' ? skip : 0
  return matched.slice(offset, typeof take === 'number' ? offset + take : undefined).map(row => ({
    id: row.id, fileId: row.fileId, task: row.task, status: row.status,
    mimeType: row.mimeType, outputMime: row.outputMime,
    originalBytes: row.originalBytes, outputBytes: row.outputBytes,
    expiresAt: row.expiresAt, errorCode: row.errorCode, createdAt: row.createdAt, updatedAt: row.updatedAt ?? row.createdAt, queuedAt: row.createdAt,
    file: { name: row.fileName },
  }))
})
Reflect.set(prisma.compressionJob, 'groupBy', async ({ by, where }: Row) => {
  assert.deepEqual(by, ['task'])
  const matched = [...jobs.values()].filter(row => matchesJob(row, where) && row.outputBytes !== null)
  return [...new Set(matched.map(row => row.task))].map(task => {
    const rows = matched.filter(row => row.task === task)
    const originalBytes = rows.reduce((sum, row) => sum + row.originalBytes, 0n)
    const outputBytes = rows.reduce((sum, row) => sum + row.outputBytes!, 0n)
    return { task, _sum: { originalBytes, outputBytes } }
  })
})
Reflect.set(prisma.compressionJob, 'count', async ({ where }: Row) =>
  [...jobs.values()].filter(row => matchesJob(row, where)).length,
)

const router = createCompressionRouter({
  listWorkers: async (userId: string) => {
    calls.listWorkers.push(userId)
    return workerRows.map(row => ({ ...row, tasks: [...row.tasks] }))
  },
  register: async (options) => {
    calls.register.push(options)
    return { token: 'issued-worker-token' }
  },
  manage: async (options) => {
    calls.manage.push(options)
  },
  queueManual: async (options) => {
    calls.queueManual.push(options)
    return { ...queueResult }
  },
  decide: async ({ userId, id, action }) => {
    calls.decide.push({ userId, id, action })
    if (decideError) throw decideError
  },
})

let base: string
let server: ReturnType<ReturnType<typeof express>['listen']>
beforeAll(async () => {
  const app = express()
  app.use(express.json({ limit: '256kb' }))
  app.use('/compression', router)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/compression`
})
beforeEach(() => {
  policies.clear(); jobs.clear(); policyUpserts.length = 0; jobFindCalls.length = 0
  users.set(ownerId, { role: 'user', status: 'active' })
  users.set(adminId, { role: 'admin', status: 'active' })
  users.set(otherId, { role: 'user', status: 'active' })
  users.set(inactiveId, { role: 'user', status: 'disabled' })
  workerRows = []
  queueResult = { queued: 0, skipped: 0 }
  decideError = null
  for (const key of Object.keys(calls) as Array<keyof typeof calls>) calls[key].length = 0
})
afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))

async function call(method: string, path: string, data?: unknown, token: string | null = ownerToken) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const text = response.status === 204 ? '' : await response.text()
  const body = text ? JSON.parse(text) : null
  return {
    status: response.status,
    body,
    cache: response.headers.get('cache-control'),
    nosniff: response.headers.get('x-content-type-options'),
    vary: response.headers.get('vary'),
  }
}

test('router export exists and owner routes require an active authenticated account', async () => {
  assert.equal(typeof compressionRouter, 'function')

  const missing = await call('GET', '', undefined, null)
  assert.equal(missing.status, 401)
  assert.equal(missing.body.code, 'AUTH_REQUIRED')
  assert.equal(missing.cache, 'private, no-store')
  assert.equal(missing.nosniff, 'nosniff')
  assert.equal(missing.vary, 'Authorization')

  const invalid = await call('GET', '', undefined, 'not-a-token')
  assert.equal(invalid.status, 401)

  const inactive = await call('GET', '', undefined, inactiveToken)
  assert.equal(inactive.status, 403)
  assert.equal(inactive.body.code, 'OWNER_INACTIVE')
  assert.equal(calls.listWorkers.length, 0)

  workerRows = [
    { id: randomUUID(), name: 'Desk', tasks: ['image.compress', 'video.compress'], online: false, paused: true, secret: 'strip-me' },
  ]
  const ok = await call('GET', '', undefined, ownerToken)
  assert.equal(ok.status, 200)
  assert.deepEqual(ok.body, {
    policy: { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' },
    workers: [
      { id: workerRows[0].id, name: 'Desk', tasks: ['image.compress', 'video.compress'], online: false, paused: true },
    ],
    jobs: [],
    nextCursor: null,
    savedBytes: '0',
    savedImageBytes: '0',
    savedVideoBytes: '0',
    reviewCount: 0,
  })
  assert.deepEqual(calls.listWorkers, [ownerId])
})

test('external-only waits without a worker and routing stays owner-scoped', async () => {
  workerRows = []
  const job = addJob()
  const routing = { 'image.compress': { mode: 'external-only' }, 'video.compress': { mode: 'external-only' } }
  assert.equal((await call('PATCH', '/routing', { routing }, inactiveToken)).status, 403)
  assert.equal((await call('PATCH', '/routing', { routing }, ownerToken)).status, 200)
  assert.deepEqual((await call('GET', '/routing', undefined, ownerToken)).body, { routing })
  assert.equal((await call('GET', '/routing', undefined, otherToken)).body.routing['image.compress'].mode, 'external-only')
  assert.equal((await call('GET', '?status=waiting', undefined, ownerToken)).body.jobs[0].id, job.id)
  assert.equal((await call('GET', '?status=queued', undefined, ownerToken)).body.jobs.length, 0)
  const invalid = { ...routing, 'image.compress': { mode: 'specific' } }
  assert.equal((await call('PATCH', '/routing', { routing: invalid }, ownerToken)).status, 400)
  for (const rule of [{ mode: 'specific', workerId: 'builtin' }, { mode: 'prefer-builtin' }, { mode: 'automatic' }]) {
    assert.equal((await call('PATCH', '/routing', { routing: { ...routing, 'image.compress': rule } }, ownerToken)).status, 400)
  }
})

test('GET lists only owned jobs with documented fields, status filtering and completed savings', async () => {
  addPolicy(ownerId, { automatic: true, imageMiB: 7, videoMiB: 120, mode: 'replace-v2' })
  addPolicy(otherId, { automatic: true, imageMiB: 1, videoMiB: 1, mode: 'replace' })
  const older = addJob({
    status: 'completed', originalBytes: 10_000n, outputBytes: 8_500n,
    createdAt: new Date('2026-01-01T10:00:00.000Z'), outputMime: 'image/webp',
  })
  const review = addJob({
    fileId: randomUUID(), fileName: 'clip.png', status: 'review', task: 'image.compress',
    mimeType: 'image/png', outputMime: 'image/webp', originalBytes: 2_000_000n, outputBytes: 1_500_000n,
    expiresAt: new Date('2026-01-08T10:00:00.000Z'),
    createdAt: new Date('2026-01-03T10:00:00.000Z'),
  })
  const failed = addJob({
    fileName: 'broken.mp4', task: 'video.compress', status: 'failed', mimeType: 'video/mp4',
    errorCode: 'WORKER_FAILED', originalBytes: 5_000_000n,
    createdAt: new Date('2026-01-02T10:00:00.000Z'),
  })
  addJob({ userId: otherId, status: 'completed', originalBytes: 9_999_999n, outputBytes: 1n })
  addJob({ userId: ownerId, fileUserId: otherId, status: 'completed', originalBytes: 500n, outputBytes: 1n })
  addJob({ userId: otherId, status: 'review' })
  addJob({ userId: ownerId, fileUserId: otherId, status: 'review' })

  const response = await call('GET', '', undefined, ownerToken)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.policy, { automatic: true, imageMiB: 7, videoMiB: 120, mode: 'replace' })
  assert.deepEqual(calls.listWorkers, [ownerId])
  const unknownTiming = { startedAt: null, processingFinishedAt: null, completedAt: null, progressPercent: null, etaSeconds: null, retainedCopy: false }
  assert.deepEqual(response.body.jobs, [
    {
      id: review.id, fileId: review.fileId, name: 'clip.png', task: 'image.compress',
      status: 'review', mimeType: 'image/png', outputMime: 'image/webp',
      originalBytes: '2000000', outputBytes: '1500000',
      expiresAt: '2026-01-08T10:00:00.000Z', errorCode: null, createdAt: '2026-01-03T10:00:00.000Z',
      ...unknownTiming, queuedAt: '2026-01-03T10:00:00.000Z',
    },
    {
      id: failed.id, fileId: failed.fileId, name: 'broken.mp4', task: 'video.compress',
      status: 'failed', mimeType: 'video/mp4', outputMime: null,
      originalBytes: '5000000', outputBytes: null, expiresAt: null, errorCode: 'WORKER_FAILED',
      createdAt: '2026-01-02T10:00:00.000Z',
      ...unknownTiming, queuedAt: '2026-01-02T10:00:00.000Z',
    },
    {
      id: older.id, fileId: older.fileId, name: 'photo.jpg', task: 'image.compress',
      status: 'completed', mimeType: 'image/jpeg', outputMime: 'image/webp',
      originalBytes: '10000', outputBytes: '8500', expiresAt: null, errorCode: null,
      createdAt: '2026-01-01T10:00:00.000Z',
      ...unknownTiming, queuedAt: '2026-01-01T10:00:00.000Z',
    },
  ])
  assert.equal(response.body.nextCursor, null)
  assert.equal(response.body.savedBytes, '1500')
  assert.equal(response.body.savedImageBytes, '1500')
  assert.equal(response.body.savedVideoBytes, '0')
  assert.equal(response.body.reviewCount, 1)
  assert.equal(jobFindCalls.at(-1)!.where.userId, ownerId)
  assert.deepEqual(jobFindCalls.at(-1)!.where.file, { userId: ownerId })
  assert.equal(jobFindCalls.at(-1)!.take, 51)

  const filtered = await call('GET', '?status=review', undefined, ownerToken)
  assert.equal(filtered.status, 200)
  assert.deepEqual(filtered.body.jobs.map((job: Row) => job.id), [review.id])
  assert.equal(filtered.body.savedBytes, '1500')
  assert.equal(filtered.body.reviewCount, 1)
  assert.equal(jobFindCalls.at(-1)!.where.status, 'review')

  const videos = await call('GET', '?task=video.compress', undefined, ownerToken)
  assert.equal(videos.status, 200)
  assert.deepEqual(videos.body.jobs.map((job: Row) => job.id), [failed.id])
  assert.equal(jobFindCalls.at(-1)!.where.task, 'video.compress')

  const images = await call('GET', '?task=image.compress&status=review', undefined, ownerToken)
  assert.equal(images.status, 200)
  assert.deepEqual(images.body.jobs.map((job: Row) => job.id), [review.id])

  assert.equal((await call('GET', '?task=bogus', undefined, ownerToken)).status, 400)

  const other = await call('GET', '', undefined, otherToken)
  assert.equal(other.status, 200)
  assert.equal(other.body.jobs.length, 2)
  assert.ok(other.body.jobs.every((job: Row) => job.id !== review.id))
  assert.equal(other.body.savedBytes, '9999998')
  assert.equal(other.body.savedImageBytes, '9999998')
  assert.equal(other.body.savedVideoBytes, '0')
  assert.equal(other.body.reviewCount, 1)
})

test('GET savings split completed replacements by task and clamp each aggregate', async () => {
  addJob({ status: 'completed', originalBytes: 9_007_199_254_741_000n, outputBytes: 100n })
  addJob({ task: 'video.compress', status: 'completed', originalBytes: 1000n, outputBytes: 400n })
  addJob({ task: 'video.compress', status: 'completed', originalBytes: 100n, outputBytes: 200n })
  addJob({ task: 'video.compress', status: 'completed', originalBytes: 5000n, outputBytes: null })
  addJob({ task: 'video.compress', status: 'review', originalBytes: 5000n, outputBytes: 1n })
  const response = await call('GET', '?status=failed')
  assert.equal(response.body.savedImageBytes, '9007199254740900')
  assert.equal(response.body.savedVideoBytes, '500')
  assert.equal(response.body.savedBytes, '9007199254741400')
  assert.equal(response.body.reviewCount, 1)
  addJob({ task: 'video.compress', status: 'completed', originalBytes: 1n, outputBytes: 1000n })
  const clamped = await call('GET', '?status=failed')
  assert.equal(clamped.body.savedVideoBytes, '0')
  assert.equal(clamped.body.savedBytes, '9007199254740401')
})

test('GET paginates stable newest-first jobs and validates cursor, status and unknown query keys', async () => {
  const start = Date.parse('2026-02-01T00:00:00.000Z')
  for (let index = 0; index < 51; index++) {
    const id = randomUUID()
    addJob({ id, createdAt: new Date(start + index * 1000), status: index % 2 ? 'review' : 'queued' })
  }
  const first = await call('GET', '', undefined, ownerToken)
  assert.equal(first.status, 200)
  assert.equal(first.body.jobs.length, 50)
  assert.equal(typeof first.body.nextCursor, 'string')
  assert.equal(first.body.savedBytes, '0')
  assert.equal(first.body.reviewCount, 25)
  const seen = new Set(first.body.jobs.map((job: Row) => job.id))
  assert.equal(seen.size, 50)

  const second = await call('GET', `?cursor=${encodeURIComponent(first.body.nextCursor)}`, undefined, ownerToken)
  assert.equal(second.status, 200)
  assert.equal(second.body.jobs.length, 1)
  assert.equal(second.body.nextCursor, null)
  assert.equal(second.body.reviewCount, 25)
  assert.equal(seen.has(second.body.jobs[0].id), false)

  const filtered = await call('GET', `?status=review&cursor=${encodeURIComponent(first.body.nextCursor)}`, undefined, ownerToken)
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.reviewCount, 25)
  assert.equal(jobFindCalls.at(-1)!.where.status, 'review')
  assert.ok(jobFindCalls.at(-1)!.where.OR)

  assert.equal((await call('GET', '?cursor=not-a-cursor', undefined, ownerToken)).body.code, 'INVALID_CURSOR')
  assert.equal((await call('GET', '?status=future', undefined, ownerToken)).status, 400)
  assert.equal((await call('GET', '?status=future', undefined, ownerToken)).body.code, 'VALIDATION_ERROR')
  assert.equal((await call('GET', '?extra=1', undefined, ownerToken)).status, 400)
})

test('GET numbered pages follow the filtered total and clamp out-of-range pages', async () => {
  const start = Date.parse('2026-03-01T00:00:00.000Z')
  for (let index = 0; index < 85; index++) {
    addJob({ createdAt: new Date(start + index * 1000), status: index % 2 ? 'review' : 'queued' })
  }

  const first = await call('GET', '?page=1', undefined, ownerToken)
  assert.equal(first.status, 200)
  assert.equal(first.body.jobs.length, 40)
  assert.equal(first.body.total, 85)
  assert.equal(first.body.page, 1)
  assert.equal(first.body.nextCursor, null)
  assert.equal(jobFindCalls.at(-1)!.skip, 0)
  const seen = new Set(first.body.jobs.map((job: Row) => job.id))
  assert.equal(seen.size, 40)

  const second = await call('GET', '?page=2', undefined, ownerToken)
  assert.equal(second.status, 200)
  assert.equal(second.body.page, 2)
  assert.equal(second.body.jobs.length, 40)
  assert.equal(jobFindCalls.at(-1)!.skip, 40)
  assert.ok(second.body.jobs.every((job: Row) => !seen.has(job.id)))

  const third = await call('GET', '?page=3', undefined, ownerToken)
  assert.equal(third.body.page, 3)
  assert.equal(third.body.jobs.length, 5)

  const clamped = await call('GET', '?page=9', undefined, ownerToken)
  assert.equal(clamped.status, 200)
  assert.equal(clamped.body.page, 3)
  assert.equal(clamped.body.total, 85)
  assert.equal(clamped.body.jobs.length, 5)

  const filtered = await call('GET', '?status=review&page=2', undefined, ownerToken)
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.total, 42)
  assert.equal(filtered.body.page, 2)
  assert.equal(filtered.body.jobs.length, 2)

  assert.equal((await call('GET', '?page=1&cursor=next', undefined, ownerToken)).body.code, 'VALIDATION_ERROR')
  assert.equal((await call('GET', '?page=0', undefined, ownerToken)).status, 400)
  assert.equal((await call('GET', '?page=abc', undefined, ownerToken)).status, 400)
})

test('GET orders jobs by last update so a retried older job returns to the top', async () => {
  const start = Date.parse('2026-01-01T00:00:00.000Z')
  const day = 86_400_000
  const retried = addJob({ createdAt: new Date(start), updatedAt: new Date(start + 10 * day), status: 'queued' })
  addJob({ createdAt: new Date(start + 5 * day), status: 'completed' })

  const numbered = await call('GET', '?page=1', undefined, ownerToken)
  assert.equal(numbered.status, 200)
  assert.equal(numbered.body.jobs[0].id, retried.id)

  const cursorFirst = await call('GET', '', undefined, ownerToken)
  assert.equal(cursorFirst.body.jobs[0].id, retried.id)

  const stale = Buffer.from(JSON.stringify({ v: 1, c: new Date(start).toISOString(), i: retried.id }), 'utf8').toString('base64url')
  assert.equal((await call('GET', `?cursor=${stale}`, undefined, ownerToken)).body.code, 'INVALID_CURSOR')
})

test('PATCH policy requires the full valid policy and upserts only the owner row', async () => {
  addPolicy(otherId, { automatic: false, imageMiB: 9, videoMiB: 9, mode: 'review' })
  const otherBefore = { ...policies.get(otherId)! }

  for (const body of [
    { automatic: true },
    { automatic: true, imageMiB: 5, videoMiB: 100 },
    { automatic: true, imageMiB: 5, videoMiB: 100, mode: 'review', extra: true },
    { automatic: 'yes', imageMiB: 5, videoMiB: 100, mode: 'review' },
    { automatic: true, imageMiB: 0, videoMiB: 100, mode: 'review' },
    { automatic: true, imageMiB: -1, videoMiB: 100, mode: 'review' },
    { automatic: true, imageMiB: 1.5, videoMiB: 100, mode: 'review' },
    { automatic: true, imageMiB: 5, videoMiB: 2_147_483_648, mode: 'review' },
    { automatic: true, imageMiB: 5, videoMiB: 100, mode: 'auto' },
    { automatic: true, imageMiB: 5, videoMiB: 100, mode: 'replace' },
    { automatic: true, imageMiB: '5', videoMiB: 100, mode: 'review' },
  ]) {
    const response = await call('PATCH', '/policy', body, ownerToken)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, 'VALIDATION_ERROR')
  }
  assert.equal((await call('PATCH', '/policy', undefined, ownerToken)).status, 400)
  assert.equal(policyUpserts.length, 0)

  const input = { automatic: true, imageMiB: 8, videoMiB: 128, mode: 'replace' }
  const stored = { ...input, mode: 'replace-v2' }
  const saved = await call('PATCH', '/policy', { ...input, confirmDeleteOriginal: true }, ownerToken)
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body, { policy: input })
  assert.equal(policyUpserts.length, 1)
  assert.deepEqual(policyUpserts[0], {
    where: { userId: ownerId },
    create: { userId: ownerId, ...stored },
    update: stored,
  })
  assert.deepEqual(policies.get(ownerId), { userId: ownerId, ...stored })
  assert.deepEqual(policies.get(otherId), otherBefore)

  const updated = { automatic: false, imageMiB: 1, videoMiB: 2_147_483_647, mode: 'review' }
  const again = await call('PATCH', '/policy', updated, ownerToken)
  assert.equal(again.status, 200)
  assert.deepEqual(policies.get(ownerId), { userId: ownerId, ...updated })
})

test('legacy automatic-copy policy stays paused until destructive replacement is explicitly confirmed', async () => {
  addPolicy(ownerId, { automatic: true, imageMiB: 7, videoMiB: 120, mode: 'replace' })
  const response = await call('GET', '', undefined, ownerToken)
  assert.equal(response.status, 200)
  assert.deepEqual(response.body.policy, { automatic: false, imageMiB: 7, videoMiB: 120,
    mode: 'review', replaceConfirmationRequired: true })
})

test('POST jobs requires expectedMode and passes the manual queue snapshot to queueManual', async () => {
  queueResult = { queued: 3, skipped: 2 }
  const queued = await call('POST', '/jobs', {
    fileIds: ['file-1', 'file-2'], folderIds: ['folder-1'], expectedMode: 'review',
  }, ownerToken)
  assert.equal(queued.status, 200)
  assert.deepEqual(queued.body, { queued: 3, skipped: 2 })
  assert.deepEqual(calls.queueManual, [{ userId: ownerId, fileIds: ['file-1', 'file-2'], folderIds: ['folder-1'], expectedMode: 'review' }])

  for (const body of [
    { fileIds: ['file-1'], folderIds: [] },
    { fileIds: ['file-1'], folderIds: [], expectedMode: 'auto' },
    { fileIds: ['file-1'], folderIds: [], expectedMode: null },
    { fileIds: 'file-1', folderIds: [], expectedMode: 'review' },
    { fileIds: ['file-1'], expectedMode: 'review' },
    { fileIds: ['file-1'], folderIds: [], expectedMode: 'review', extra: true },
    { fileIds: [''], folderIds: [], expectedMode: 'review' },
  ]) {
    const response = await call('POST', '/jobs', body, ownerToken)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, 'VALIDATION_ERROR')
  }
  assert.equal(calls.queueManual.length, 1)

  queueResult = { queued: 1, skipped: 0 }
  const replace = await call('POST', '/jobs', { fileIds: [], folderIds: ['folder-2'], expectedMode: 'replace' }, ownerToken)
  assert.equal(replace.status, 200)
  assert.deepEqual(calls.queueManual.at(-1), { userId: ownerId, fileIds: [], folderIds: ['folder-2'], expectedMode: 'replace' })

  const inactive = await call('POST', '/jobs', { fileIds: ['file-1'], folderIds: [], expectedMode: 'review' }, inactiveToken)
  assert.equal(inactive.status, 403)
  assert.equal(calls.queueManual.length, 2)
})

test('job replace, discard and retry actions call decide with owner scope and propagate conflicts', async () => {
  const id = randomUUID()
  for (const action of ['replace', 'discard', 'retry'] as const) {
    const response = await call('POST', `/jobs/${id}/${action}`, {}, ownerToken)
    assert.equal(response.status, 204, action)
    assert.equal(response.body, null)
    assert.deepEqual(calls.decide.at(-1), { userId: ownerId, id, action })
  }
  const noBody = await call('POST', `/jobs/${id}/retry`, undefined, ownerToken)
  assert.equal(noBody.status, 204)
  assert.equal(calls.decide.length, 4)

  assert.equal((await call('POST', `/jobs/${id}/retry`, { force: true }, ownerToken)).status, 400)
  assert.equal((await call('POST', `/jobs/${id}/retry`, {}, inactiveToken)).status, 403)
  assert.equal((await call('POST', `/jobs/${id}/cancel`, {}, ownerToken)).status, 404)
  assert.equal(calls.decide.length, 4)

  decideError = new HttpError(409, 'COMPRESSION_STALE', 'The file or compression job has changed.')
  const conflict = await call('POST', `/jobs/${id}/replace`, {}, ownerToken)
  assert.equal(conflict.status, 409)
  assert.equal(conflict.body.code, 'COMPRESSION_STALE')
})

test('worker registration requires explicit trust and active owner scope', async () => {
  const workerId = randomUUID()
  const body = { name: '  Desk worker  ', tasks: ['image.compress'], trusted: true }

  assert.equal((await call('POST', '/workers', body, null)).status, 401)
  assert.equal((await call('POST', '/workers', body, inactiveToken)).status, 403)
  assert.equal((await call('POST', '/workers', { ...body, trusted: false }, ownerToken)).status, 400)
  assert.equal((await call('POST', '/workers', { name: body.name, tasks: body.tasks }, ownerToken)).status, 400)
  assert.equal(calls.register.length, 0)
  assert.equal((await call('POST', `/workers/${workerId}/pause`, {}, inactiveToken)).status, 403)
  assert.equal(calls.manage.length, 0)

  const created = await call('POST', '/workers', body, ownerToken)
  assert.equal(created.status, 201)
  assert.deepEqual(created.body, { token: 'issued-worker-token' })
  assert.deepEqual(Object.keys(created.body), ['token'])
  assert.deepEqual(calls.register, [{ userId: ownerId, name: 'Desk worker', tasks: ['image.compress'] }])

  const both = await call('POST', '/workers', { name: 'Video desk', tasks: ['video.compress', 'image.compress'], trusted: true }, adminToken)
  assert.equal(both.status, 201)
  assert.deepEqual(calls.register.at(-1), { userId: adminId, name: 'Video desk', tasks: ['video.compress', 'image.compress'] })

  for (const invalid of [
    { name: ' ', tasks: ['image.compress'] },
    { name: 'x'.repeat(81), tasks: ['image.compress'] },
    { name: 'Worker', tasks: [] },
    { name: 'Worker', tasks: ['image.thumbnail'] },
    { name: 'Worker', tasks: ['image.compress', 'image.compress'] },
    { name: 'Worker', tasks: 'image.compress' },
    { name: 'Worker', tasks: ['image.compress'], maxConcurrency: 2 },
    { tasks: ['image.compress'] },
  ]) {
    const response = await call('POST', '/workers', { ...invalid, trusted: true }, adminToken)
    assert.equal(response.status, 400, JSON.stringify(invalid))
    assert.equal(response.body.code, 'VALIDATION_ERROR')
  }
  assert.equal(calls.register.length, 2)

  for (const action of ['pause', 'resume', 'revoke'] as const) {
    const response = await call('POST', `/workers/${workerId}/${action}`, {}, ownerToken)
    assert.equal(response.status, 204, action)
    assert.deepEqual(calls.manage.at(-1), { userId: ownerId, id: workerId, action })
  }
  const noBody = await call('POST', `/workers/${workerId}/pause`, undefined, adminToken)
  assert.equal(noBody.status, 204)
  assert.equal((await call('POST', `/workers/${workerId}/pause`, { reason: 'x' }, adminToken)).status, 400)
  assert.equal((await call('POST', `/workers/${workerId}/delete`, {}, adminToken)).status, 404)
})

test('preview, original and output endpoints stay outside the admin router', async () => {
  const id = randomUUID()
  for (const request of [
    ['POST', `/jobs/${id}/preview`],
    ['GET', `/jobs/${id}/original`],
    ['GET', `/jobs/${id}/output`],
  ] as const) {
    const response = await call(request[0], request[1], request[0] === 'POST' ? {} : undefined, ownerToken)
    assert.equal(response.status, 404, `${request[0]} ${request[1]}`)
    assert.equal(response.body.code, 'NOT_FOUND')
  }
  assert.equal(calls.decide.length, 0)
})

test('profile preferences and overrides are scoped to the owner and advertised worker choices', async () => {
  const workerId = randomUUID()
  const profiles = ['default', 'efficient'].map(id => ({ id, title: id, description: id }))
  workerRows = [{ id: workerId, name: 'Desk', tasks: ['video.compress'], profiles, online: true, paused: false }]
  const choice = { workerId, profileId: 'efficient' }
  const policy = { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' }
  const body = { fileIds: ['one'], folderIds: [], expectedMode: 'review' }
  assert.equal((await call('PATCH', '/policy', { ...policy, preferences: [choice, choice] })).status, 400)
  assert.equal((await call('PATCH', '/policy', { ...policy, preferences: [choice] })).status, 200)
  for (const override of [{ ...choice, workerId: randomUUID() }, { ...choice, profileId: 'absent' }]) {
    assert.equal((await call('POST', '/jobs', { ...body, override })).status, 400)
  }
  assert.equal(calls.queueManual.length, 0)
  assert.equal((await call('POST', '/jobs', { ...body, override: choice })).status, 200)
  assert.deepEqual(calls.queueManual[0], { ...body, userId: ownerId, override: { choice, tasks: ['video.compress'] } })
})
