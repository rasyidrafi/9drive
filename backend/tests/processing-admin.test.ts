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
  AI_ENABLED: 'false',
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { env } = require('../src/config/env.js') as typeof import('../src/config/env.js')
const { signAccessToken } = require('../src/utils/jwt.js') as typeof import('../src/utils/jwt.js')
const { tokenHash } = require('../src/modules/workers/runtime.js') as typeof import('../src/modules/workers/runtime.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const { requireAdmin, requireAuth } = require('../src/middleware/auth.middleware.js') as typeof import('../src/middleware/auth.middleware.js')
const { processingAdminRouter } = require('../src/modules/workers/processing-admin.routes.js') as typeof import('../src/modules/workers/processing-admin.routes.js')

type Row = Record<string, any>

const ownerId = randomUUID()
const otherAdminId = randomUUID()
const memberId = randomUUID()
const disabledAdminId = randomUUID()
const ownerToken = signAccessToken({ sub: ownerId, sid: randomUUID() })
const otherAdminToken = signAccessToken({ sub: otherAdminId, sid: randomUUID() })
const memberToken = signAccessToken({ sub: memberId, sid: randomUUID() })
const disabledAdminToken = signAccessToken({ sub: disabledAdminId, sid: randomUUID() })

const users = new Map<string, { role: string; status: string }>()
const workers = new Map<string, Row>()
const policies = new Map<string, Row>()
const jobs = new Map<string, Row>()
const workerCreates: Row[] = []
const policyUpserts: Row[] = []
const transactions: Row[] = []
const rawQueries: string[] = []
const rawWrites: string[] = []
const jobFindCalls: Row[] = []

function pick(row: Row, select?: Row): Row {
  if (!select) return { ...row }
  const result: Row = {}
  for (const [key, value] of Object.entries(select)) {
    if (value === true) result[key] = row[key]
  }
  return result
}

function matches(row: Row, where: Row = {}): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (value === undefined) continue
    if (key === 'OR') {
      if (!Array.isArray(value) || !value.some((clause: Row) => matches(row, clause))) return false
      continue
    }
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
      const filter = value as Row
      if ('in' in filter && !filter.in.includes(row[key])) return false
      if ('equals' in filter && row[key] !== filter.equals) return false
      if ('not' in filter && row[key] === filter.not) return false
      if ('gt' in filter && !(row[key] > filter.gt)) return false
      if ('lt' in filter && !(row[key] < filter.lt)) return false
      continue
    }
    if (row[key] !== value) return false
  }
  return true
}

function applyJobData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (key === 'attempt' && value !== null && typeof value === 'object' && 'increment' in value) {
      row.attempt += Number(value.increment)
      continue
    }
    row[key] = value
  }
}

function updateJobs(where: Row, data: Row): { count: number } {
  let count = 0
  for (const job of jobs.values()) {
    if (!matches(job, where)) continue
    applyJobData(job, data)
    count++
  }
  return { count }
}

function addWorker(over: Row = {}): Row {
  const row: Row = {
    id: randomUUID(),
    userId: ownerId,
    name: 'Processing box',
    status: 'active',
    managedKey: null,
    grants: [],
    credentialHash: 'credential-secret',
    processingGrants: ['image.rendition'],
    processingTasks: ['image.rendition'],
    processingHeartbeatAt: new Date(),
    processingConcurrency: 1,
    processingResources: null,
    processingCapabilities: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...over,
  }
  workers.set(row.id, row)
  return row
}

function addJob(over: Row = {}): Row {
  const now = new Date('2026-01-01T00:00:00.000Z')
  const row: Row = {
    id: randomUUID(),
    userId: ownerId,
    task: 'image.rendition',
    status: 'queued',
    params: { secret: 'params-secret' },
    result: { secret: 'result-secret' },
    inputBytes: 123n,
    priority: 2,
    workerId: null,
    targetWorkerId: null,
    leaseHash: 'lease-hash-secret',
    leaseExpiresAt: null,
    attempt: 0,
    progressPercent: null,
    etaAt: null,
    errorCode: null,
    createdAt: now,
    startedAt: null,
    completedAt: null,
    updatedAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    ...over,
  }
  jobs.set(row.id, row)
  return row
}

function addPolicy(userId: string, routing: unknown): Row {
  const row = { userId, routing: typeof routing === 'string' ? routing : JSON.stringify(routing) }
  policies.set(userId, row)
  return row
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({
  expiresAt: new Date(Date.now() + 60_000),
  revokedAt: null,
}))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => {
  const row = users.get(where.id)
  return row ? { ...row } : null
})

Reflect.set(prisma.workerPolicy, 'findUnique', async ({ where, select }: Row) => {
  const row = policies.get(where.userId)
  return row ? pick(row, select ?? { userId: true, routing: true }) : null
})
Reflect.set(prisma.workerPolicy, 'upsert', async ({ where, create, update }: Row) => {
  policyUpserts.push({ where, create, update })
  const existing = policies.get(where.userId)
  const row = existing ? { ...existing, ...update } : { ...create }
  policies.set(where.userId, row)
  return { ...row }
})

Reflect.set(prisma.registeredWorker, 'create', async ({ data }: Row) => {
  workerCreates.push({ ...data })
  const row = {
    id: randomUUID(),
    status: 'active',
    managedKey: null,
    grants: [],
    maxConcurrency: 1,
    processingTasks: null,
    processingHeartbeatAt: null,
    processingConcurrency: 1,
    processingResources: null,
    processingCapabilities: null,
    credentialHash: null,
    createdAt: new Date(),
    ...data,
  }
  workers.set(row.id, row)
  return { ...row }
})
Reflect.set(prisma.registeredWorker, 'findMany', async ({ where, select }: Row) =>
  [...workers.values()].filter((row) => matches(row, where)).map((row) => pick(row, select)),
)

Reflect.set(prisma.processingJob, 'findMany', async ({ where, select, orderBy, take }: Row) => {
  jobFindCalls.push({ where, select, orderBy, take })
  let rows = [...jobs.values()].filter((row) => matches(row, where))
  if (Array.isArray(orderBy) && orderBy[0]?.createdAt === 'desc') {
    rows = rows.sort(
      (left, right) =>
        right.createdAt.getTime() - left.createdAt.getTime() ||
        right.id.localeCompare(left.id),
    )
  }
  if (typeof take === 'number') rows = rows.slice(0, take)
  return rows.map((row) => pick(row, select))
})

Reflect.set(prisma, '$transaction', async (run: (tx: Row) => Promise<unknown>, options: Row) => {
  transactions.push({ options })
  const lockedWorkers = new Set<string>()
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim()
      rawQueries.push(sql)
      if (sql === 'SELECT id FROM workers WHERE id = ? AND user_id = ? FOR UPDATE') {
        const [id, userId] = params as string[]
        const row = [...workers.values()].find(
          (worker) => worker.id === id && worker.userId === userId,
        )
        if (row === undefined) return []
        lockedWorkers.add(row.id)
        return [{ id: row.id }]
      }
      if (sql === 'SELECT routing FROM worker_policies WHERE userId = ? FOR UPDATE') {
        const [userId] = params as string[]
        const row = policies.get(userId)
        return row === undefined ? [] : [{ routing: row.routing }]
      }
      throw new Error(`Unexpected raw query: ${sql}`)
    },
    $executeRaw: async (strings: TemplateStringsArray, ...params: unknown[]) => {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim()
      rawWrites.push(sql)
      if (sql.startsWith('INSERT INTO worker_policies')) {
        const [userId] = params as string[]
        if (!policies.has(userId)) policies.set(userId, { userId, routing: '{}' })
        return 1
      }
      if (sql.startsWith('UPDATE worker_policies SET routing = ? WHERE userId = ?')) {
        const [routing, userId] = params as string[]
        policies.set(userId, { userId, routing })
        return 1
      }
      throw new Error(`Unexpected raw write: ${sql}`)
    },
    workerPolicy: {
      findUnique: async ({ where, select }: Row) => {
        const row = policies.get(where.userId)
        return row ? pick(row, select ?? { userId: true, routing: true }) : null
      },
      upsert: async ({ where, create, update }: Row) => {
        policyUpserts.push({ where, create, update })
        const existing = policies.get(where.userId)
        const row = existing ? { ...existing, ...update } : { ...create }
        policies.set(where.userId, row)
        return { ...row }
      },
      update: async ({ where, data }: Row) => {
        const existing = policies.get(where.userId)
        assert.ok(existing)
        Object.assign(existing, data)
        return { ...existing }
      },
    },
    registeredWorker: {
      findFirst: async ({ where, select }: Row) => {
        const row = [...workers.values()].find((candidate) => matches(candidate, where))
        return row === undefined ? null : pick(row, select)
      },
      update: async ({ where, data }: Row) => {
        const row = [...workers.values()].find((candidate) => matches(candidate, where))
        assert.ok(row)
        assert.ok(lockedWorkers.has(row.id), 'worker lock must be held before mutation')
        Object.assign(row, data)
        return pick(row)
      },
    },
    processingJob: {
      updateMany: async ({ where, data }: Row) => {
        const associated = where.workerId ?? where.targetWorkerId
        if (typeof associated === 'string') {
          assert.ok(lockedWorkers.has(associated), 'worker lock must be held before cancelling jobs')
        }
        return updateJobs(where, data)
      },
    },
  }
  return run(tx)
})

let base: string
let server: ReturnType<ReturnType<typeof express>['listen']>

beforeAll(async () => {
  assert.equal(typeof processingAdminRouter, 'function')
  const app = express()
  app.use(express.json())
  app.use('/system/workers/processing', requireAuth, requireAdmin, processingAdminRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/system/workers/processing`
})

beforeEach(() => {
  users.clear()
  users.set(ownerId, { role: 'admin', status: 'active' })
  users.set(otherAdminId, { role: 'admin', status: 'active' })
  users.set(memberId, { role: 'user', status: 'active' })
  users.set(disabledAdminId, { role: 'admin', status: 'disabled' })
  workers.clear()
  policies.clear()
  jobs.clear()
  workerCreates.length = 0
  policyUpserts.length = 0
  transactions.length = 0
  rawQueries.length = 0
  rawWrites.length = 0
  jobFindCalls.length = 0
  env.AI_ENABLED = false
})

afterAll(() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))))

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
  const body: any = text ? JSON.parse(text) : null
  return {
    status: response.status,
    text,
    body,
    headers: response.headers,
  }
}

test('overview is admin-scoped, defaults to external routing, and never exposes job internals', async () => {
  assert.equal((await call('GET', '', undefined, null)).status, 401)
  assert.equal((await call('GET', '', undefined, memberToken)).status, 403)
  assert.equal((await call('GET', '', undefined, disabledAdminToken)).status, 403)

  addPolicy(ownerId, {
    'video.rendition': { mode: 'external-only' },
    'ai.preview': { mode: 'external-only' },
    'image.classification': { mode: 'specific', workerId: 'ai-box' },
  })
  addPolicy(otherAdminId, { 'image.rendition': { mode: 'external-only' } })

  const worker = addWorker({ name: 'Rendering box' })
  const etaAt = new Date(Date.now() + 60_000)
  const running = addJob({
    task: 'image.rendition',
    status: 'leased',
    workerId: worker.id,
    createdAt: new Date('2026-01-05T00:00:00.000Z'),
    startedAt: new Date('2026-01-05T00:00:05.000Z'),
    progressPercent: 42,
    etaAt,
    leaseHash: 'running-lease-secret',
  })
  const completedA = addJob({
    task: 'image.rendition',
    status: 'completed',
    workerId: worker.id,
    createdAt: new Date('2026-01-04T00:00:00.000Z'),
    startedAt: new Date('2026-01-04T00:00:00.000Z'),
    completedAt: new Date('2026-01-04T00:00:10.000Z'),
    progressPercent: 100,
    leaseHash: null,
    result: { secret: 'result-secret-a' },
  })
  const completedB = addJob({
    task: 'image.rendition',
    status: 'completed',
    workerId: 'builtin',
    createdAt: new Date('2026-01-03T00:00:00.000Z'),
    startedAt: new Date('2026-01-03T00:00:00.000Z'),
    completedAt: new Date('2026-01-03T00:00:20.000Z'),
    progressPercent: 100,
    leaseHash: null,
    result: { secret: 'result-secret-b' },
  })
  const failed = addJob({
    task: 'video.rendition',
    status: 'failed',
    workerId: worker.id,
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    startedAt: new Date('2026-01-02T00:00:00.000Z'),
    completedAt: new Date('2026-01-02T00:00:04.000Z'),
    errorCode: 'WORKER_FAILED',
    leaseHash: null,
  })
  const foreignJob = addJob({
    userId: otherAdminId,
    task: 'image.rendition',
    status: 'completed',
    workerId: 'foreign-worker',
    createdAt: new Date('2026-01-06T00:00:00.000Z'),
    startedAt: new Date('2026-01-06T00:00:00.000Z'),
    completedAt: new Date('2026-01-06T00:01:40.000Z'),
    result: { secret: 'foreign-result-secret' },
  })

  const response = await call('GET', '', undefined, ownerToken)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  assert.match(String(response.headers.get('vary')), /Authorization/)

  assert.deepEqual(response.body.tasks, ['image.rendition', 'video.rendition', 'video.frame'])
  assert.deepEqual(Object.keys(response.body.routing), [
    'image.rendition',
    'video.rendition',
    'video.frame',
  ])
  assert.deepEqual(response.body.routing['image.rendition'], { mode: 'external-only' })
  assert.deepEqual(response.body.routing['video.rendition'], { mode: 'external-only' })
  assert.deepEqual(response.body.routing['video.frame'], { mode: 'external-only' })

  assert.deepEqual(
    response.body.jobs.map((job: Row) => job.id),
    [running.id, completedA.id, completedB.id, failed.id],
  )
  const runningJob = response.body.jobs[0]
  assert.deepEqual(Object.keys(runningJob).sort(), [
    'completedAt',
    'createdAt',
    'errorCode',
    'etaSeconds',
    'id',
    'processingFinishedAt',
    'progressPercent',
    'queuedAt',
    'startedAt',
    'status',
    'task',
    'workerId',
  ])
  assert.equal(runningJob.status, 'leased')
  assert.equal(runningJob.workerId, worker.id)
  assert.equal(runningJob.progressPercent, 42)
  assert.ok(typeof runningJob.etaSeconds === 'number' && runningJob.etaSeconds > 55)
  assert.equal(runningJob.completedAt, null)
  assert.equal(runningJob.errorCode, null)
  assert.equal(response.body.jobs[2].createdAt, '2026-01-03T00:00:00.000Z')

  assert.deepEqual(response.body.stats, [
    { task: 'image.rendition', completed: 2, failed: 0, averageSeconds: 15 },
    { task: 'video.rendition', completed: 0, failed: 1, averageSeconds: null },
    { task: 'video.frame', completed: 0, failed: 0, averageSeconds: null },
  ])

  for (const secret of [
    'params-secret',
    'result-secret-a',
    'result-secret-b',
    'running-lease-secret',
    'lease-hash-secret',
    'foreign-result-secret',
  ]) {
    assert.equal(response.text.includes(secret), false, secret)
  }
  assert.equal(response.body.jobs.some((job: Row) => job.id === foreignJob.id), false)
  assert.equal(jobFindCalls.some((find) => find.where.userId === ownerId), true)
  assert.equal(jobFindCalls.some((find) => find.where.userId === otherAdminId), false)
})

test('routing patch validates specific owned grants and preserves shared entries under lock', async () => {
  addPolicy(ownerId, {
    'video.frame': { mode: 'external-only' },
    'ai.preview': { mode: 'external-only' },
    'image.classification': { mode: 'specific', workerId: 'ai-box' },
  })
  const owned = addWorker({
    processingGrants: ['image.rendition', 'video.rendition'],
    status: 'active',
  })
  const paused = addWorker({
    processingGrants: ['video.frame'],
    status: 'paused',
  })
  const foreign = addWorker({
    userId: otherAdminId,
    processingGrants: ['image.rendition'],
  })
  const revoked = addWorker({
    processingGrants: ['image.rendition'],
    status: 'revoked',
  })
  const managed = addWorker({
    processingGrants: ['image.rendition'],
    managedKey: 'processing:host',
  })
  const unownedGrant = addWorker({
    processingGrants: ['video.rendition'],
  })

  const saved = await call(
    'PATCH',
    '/routing',
    {
      routing: {
        'image.rendition': { mode: 'specific', workerId: owned.id },
        'video.rendition': { mode: 'external-only' },
      },
    },
    ownerToken,
  )
  assert.equal(saved.status, 200)
  assert.deepEqual(saved.body.routing, {
    'image.rendition': { mode: 'specific', workerId: owned.id },
    'video.rendition': { mode: 'external-only' },
    'video.frame': { mode: 'external-only' },
  })
  assert.equal(transactions.length, 1)
  assert.equal(transactions[0].options.isolationLevel, 'ReadCommitted')
  assert.deepEqual(rawQueries, ['SELECT routing FROM worker_policies WHERE userId = ? FOR UPDATE'])
  assert.equal(rawWrites.length, 1)
  assert.match(rawWrites[0], /INSERT INTO worker_policies/)
  assert.deepEqual(JSON.parse(policies.get(ownerId)!.routing), {
    'video.frame': { mode: 'external-only' },
    'ai.preview': { mode: 'external-only' },
    'image.classification': { mode: 'specific', workerId: 'ai-box' },
    'image.rendition': { mode: 'specific', workerId: owned.id },
    'video.rendition': { mode: 'external-only' },
  })
  assert.equal(policyUpserts.length, 1)

  const pausedSaved = await call(
    'PATCH',
    '/routing',
    { routing: { 'video.frame': { mode: 'specific', workerId: paused.id } } },
    ownerToken,
  )
  assert.equal(pausedSaved.status, 200)
  assert.deepEqual(pausedSaved.body.routing['video.frame'], {
    mode: 'specific',
    workerId: paused.id,
  })

  const before = policies.get(ownerId)!.routing
  const invalidBodies: Array<{ body: unknown; label: string }> = [
    { label: 'foreign worker', body: { routing: { 'image.rendition': { mode: 'specific', workerId: foreign.id } } } },
    { label: 'missing grant', body: { routing: { 'image.rendition': { mode: 'specific', workerId: unownedGrant.id } } } },
    { label: 'revoked worker', body: { routing: { 'image.rendition': { mode: 'specific', workerId: revoked.id } } } },
    { label: 'managed worker', body: { routing: { 'image.rendition': { mode: 'specific', workerId: managed.id } } } },
    { label: 'builtin worker', body: { routing: { 'image.rendition': { mode: 'specific', workerId: 'builtin' } } } },
    { label: 'missing target', body: { routing: { 'image.rendition': { mode: 'specific' } } } },
    { label: 'target on non-specific', body: { routing: { 'image.rendition': { mode: 'external-only', workerId: owned.id } } } },
    { label: 'unknown task', body: { routing: { 'image.thumbnail': { mode: 'external-only' } } } },
    { label: 'disabled AI task', body: { routing: { 'ai.preview': { mode: 'external-only' } } } },
    { label: 'extra rule field', body: { routing: { 'image.rendition': { mode: 'external-only', extra: true } } } },
    { label: 'extra body field', body: { routing: {}, extra: true } },
    { label: 'invalid mode', body: { routing: { 'image.rendition': { mode: 'invalid' } } } },
    { label: 'missing routing', body: {} },
  ]
  for (const { body, label } of invalidBodies) {
    const response = await call('PATCH', '/routing', body, ownerToken)
    assert.equal(response.status, 400, label)
    assert.equal(response.body.code, 'VALIDATION_ERROR', label)
  }
  assert.equal(policies.get(ownerId)!.routing, before)

  env.AI_ENABLED = true
  try {
    const aiPatch = await call(
      'PATCH',
      '/routing',
      {
        routing: {
          'ai.preview': { mode: 'external-only' },
          'people.grouping': { mode: 'external-only' },
        },
      },
      ownerToken,
    )
    assert.equal(aiPatch.status, 200)
    assert.deepEqual(aiPatch.body.routing['ai.preview'], { mode: 'external-only' })
    assert.deepEqual(aiPatch.body.routing['people.grouping'], { mode: 'external-only' })
    assert.deepEqual(aiPatch.body.routing['people.thumbnail'], { mode: 'external-only' })
    assert.equal('image.classification' in aiPatch.body.routing, false)
    const overview = await call('GET', '', undefined, ownerToken)
    assert.deepEqual(overview.body.tasks, [
      'image.rendition',
      'video.rendition',
      'video.frame',
      'ai.preview',
      'people.thumbnail',
      'people.grouping',
    ])
    assert.deepEqual(overview.body.routing['image.rendition'], {
      mode: 'specific',
      workerId: owned.id,
    })
  } finally {
    env.AI_ENABLED = false
  }
})

test('enrollment issues a random hash-only token and only grants processing tasks', async () => {
  const created = await call(
    'POST',
    '',
    { name: '  Render box  ', tasks: ['image.rendition', 'video.rendition'], trusted: true },
    ownerToken,
  )
  assert.equal(created.status, 201)
  assert.deepEqual(Object.keys(created.body), ['token'])
  const raw = String(created.body.token)
  assert.match(raw, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(workerCreates.length, 1)
  assert.deepEqual(workerCreates[0], {
    userId: ownerId,
    name: 'Render box',
    status: 'active',
    managedKey: null,
    grants: [],
    credentialHash: tokenHash(raw),
    processingGrants: ['image.rendition', 'video.rendition'],
  })
  const row = [...workers.values()][0]
  assert.equal(row.credentialHash, tokenHash(raw))
  assert.notEqual(row.credentialHash, raw)
  assert.deepEqual(row.grants, [])
  assert.deepEqual(row.processingGrants, ['image.rendition', 'video.rendition'])
  assert.equal(created.text.includes(row.credentialHash), false)

  const second = await call(
    'POST',
    '',
    { name: 'Frame box', tasks: ['video.frame'], trusted: true },
    ownerToken,
  )
  assert.equal(second.status, 201)
  assert.notEqual(second.body.token, raw)

  assert.equal(
    (await call('POST', '', { name: 'Member box', tasks: ['image.rendition'], trusted: true }, memberToken)).status,
    403,
  )
  assert.equal(workerCreates.length, 2)

  const invalid = [
    undefined,
    {},
    { name: 'Worker', tasks: ['image.rendition'] },
    { name: 'Worker', tasks: ['image.rendition'], trusted: false },
    { name: 'Worker', tasks: ['image.rendition'], trusted: 'true' },
    { name: '   ', tasks: ['image.rendition'], trusted: true },
    { name: 'x'.repeat(81), tasks: ['image.rendition'], trusted: true },
    { name: 'Worker', tasks: [], trusted: true },
    { name: 'Worker', tasks: ['unknown.task'], trusted: true },
    { name: 'Worker', tasks: ['image.rendition', 'image.rendition'], trusted: true },
    { name: 'Worker', tasks: 'image.rendition', trusted: true },
    { name: 'Worker', tasks: ['ai.preview'], trusted: true },
    { name: 'Worker', tasks: ['people.thumbnail'], trusted: true },
    { name: 'Worker', tasks: ['image.rendition'], trusted: true, extra: true },
  ]
  for (const body of invalid) {
    const response = await call('POST', '', body, ownerToken)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.equal(response.body.code, 'VALIDATION_ERROR')
  }
  assert.equal(workerCreates.length, 2)

  env.AI_ENABLED = true
  try {
    const ai = await call(
      'POST',
      '',
      { name: 'AI box', tasks: ['ai.preview', 'people.grouping'], trusted: true },
      ownerToken,
    )
    assert.equal(ai.status, 201)
    assert.deepEqual(workerCreates.at(-1)!.processingGrants, ['ai.preview', 'people.grouping'])
  } finally {
    env.AI_ENABLED = false
  }
})

test('revocation is owner-scoped, locks the worker, and cancels only its active jobs', async () => {
  const worker = addWorker({
    name: 'Revoke box',
    credentialHash: 'hash-to-clear',
    processingHeartbeatAt: new Date(),
    processingGrants: ['image.rendition', 'video.rendition'],
  })
  const otherWorker = addWorker({ name: 'Other box' })
  const foreign = addWorker({ userId: otherAdminId, name: 'Foreign box' })
  const aiWorker = addWorker({
    name: 'AI box',
    processingGrants: null,
    grants: [{ task: 'image.ocr' }],
  })
  const managed = addWorker({ name: 'Managed box', managedKey: 'processing:builtin' })
  const builtin = addWorker({ id: 'builtin', name: 'Built-in box' })

  const leased = addJob({
    workerId: worker.id,
    status: 'leased',
    leaseHash: 'lease-a',
    leaseExpiresAt: new Date(Date.now() + 60_000),
    startedAt: new Date(),
    targetWorkerId: null,
  })
  const queued = addJob({
    workerId: worker.id,
    status: 'queued',
    targetWorkerId: null,
  })
  const targeted = addJob({
    workerId: null,
    status: 'queued',
    targetWorkerId: worker.id,
  })
  const otherLease = addJob({
    workerId: otherWorker.id,
    status: 'leased',
    leaseHash: 'lease-other',
  })
  const otherTarget = addJob({
    workerId: null,
    status: 'queued',
    targetWorkerId: otherWorker.id,
  })
  const completed = addJob({
    workerId: worker.id,
    status: 'completed',
    completedAt: new Date(),
  })
  const failed = addJob({
    workerId: worker.id,
    status: 'failed',
    errorCode: 'WORKER_FAILED',
  })

  const response = await call('POST', `/${worker.id}/revoke`, {}, ownerToken)
  assert.equal(response.status, 204)
  assert.equal(response.body, null)
  assert.equal(transactions.length, 1)
  assert.equal(transactions[0].options.isolationLevel, 'ReadCommitted')
  assert.deepEqual(rawQueries, ['SELECT id FROM workers WHERE id = ? AND user_id = ? FOR UPDATE'])

  assert.equal(worker.status, 'revoked')
  assert.equal(worker.credentialHash, null)
  assert.equal(worker.processingHeartbeatAt, null)
  assert.deepEqual(worker.processingGrants, ['image.rendition', 'video.rendition'])

  for (const job of [leased, queued, targeted]) {
    assert.equal(job.status, 'cancelled')
    assert.ok(job.completedAt instanceof Date)
    assert.equal(job.errorCode, 'WORKER_REVOKED')
    assert.equal(job.leaseHash, null)
    assert.equal(job.leaseExpiresAt, null)
  }
  assert.equal(otherLease.status, 'leased')
  assert.equal(otherTarget.status, 'queued')
  assert.equal(completed.status, 'completed')
  assert.equal(failed.status, 'failed')

  const again = await call('POST', `/${worker.id}/revoke`, undefined, ownerToken)
  assert.equal(again.status, 204)

  const untouched = [foreign, aiWorker, managed, builtin].map((row) => ({
    id: row.id,
    original: { ...row },
  }))
  for (const id of [foreign.id, aiWorker.id, managed.id, builtin.id, randomUUID()]) {
    const missing = await call('POST', `/${id}/revoke`, {}, ownerToken)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.code, 'PROCESSING_WORKER_NOT_FOUND')
  }
  for (const { id, original } of untouched) {
    const row = workers.get(id)!
    assert.equal(row.status, original.status)
    assert.equal(row.credentialHash, original.credentialHash)
    assert.equal(row.processingHeartbeatAt?.getTime(), original.processingHeartbeatAt?.getTime())
  }

  const invalidBody = await call('POST', `/${worker.id}/revoke`, { reason: 'x' }, ownerToken)
  assert.equal(invalidBody.status, 400)
  assert.equal(invalidBody.body.code, 'VALIDATION_ERROR')
  const invalidId = await call('POST', `/${'x'.repeat(65)}/revoke`, {}, ownerToken)
  assert.equal(invalidId.status, 400)
  assert.equal(invalidId.body.code, 'VALIDATION_ERROR')
  assert.equal((await call('POST', `/${worker.id}/delete`, {}, ownerToken)).status, 404)
})
