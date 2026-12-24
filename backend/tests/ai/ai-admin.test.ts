import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../../src/config/prisma.js') as typeof import('../../src/config/prisma.js')
const { signAccessToken } = require('../../src/utils/jwt.js') as typeof import('../../src/utils/jwt.js')
const { errorMiddleware } = require('../../src/middleware/error.middleware.js') as typeof import('../../src/middleware/error.middleware.js')
const { aiAdminRouter } = require('../../src/modules/ai/admin.routes.js') as typeof import('../../src/modules/ai/admin.routes.js')

const owner = randomUUID()
const other = randomUUID()
const member = randomUUID()
const adminToken = signAccessToken({ sub: owner, sid: 'owner-session' })
const memberToken = signAccessToken({ sub: member, sid: 'member-session' })
const grant = { task: 'image.classification', modelId: 'local/Vision', modelRevision: 'v1' }
const workerInput = { name: 'vision', grants: [grant], maxConcurrency: 2 }

type Row = Record<string, any>
const workers = new Map<string, Row>()
const files = new Map<string, Row>()
const jobs = new Map<string, Row>()

function addWorker(over: Row = {}): Row {
  const row = {
    ...workerInput, id: randomUUID(), userId: owner, status: 'active', createdAt: new Date(), lastSeenAt: null,
    enrollmentExpiresAt: null, credentialHash: 'credential-hash', sessionHash: 'session-hash', sessionExpiresAt: new Date(),
    ...over,
  }
  workers.set(row.id, row)
  return row
}

function addFile(over: Row = {}): Row {
  const row = { id: randomUUID(), userId: owner, status: 'active', mimeType: 'image/webp', ...over }
  files.set(row.id, row)
  return row
}

function addJob(over: Row = {}): Row {
  const row = {
    id: randomUUID(), userId: owner, fileId: over.fileId ?? addFile().id, workerId: null,
    ...grant,
    status: 'queued', attempt: 0, result: null, errorCode: null, updatedAt: new Date(), ...over,
  }
  jobs.set(row.id, row)
  return row
}

function select(row: Row, fields: Row) {
  return Object.fromEntries(Object.keys(fields).map((key) => [key, row[key]]))
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR') return value.some((clause: Row) => matches(row, clause))
    if ((key === 'task' || key === 'id') && value.in) return value.in.includes(row[key])
    if (key === 'file') {
      const file = files.get(row.fileId)
      return file !== undefined && matches(file, value)
    }
    if (key === 'attempt' && typeof value === 'object') return value.lt === undefined ? row.attempt >= value.gte : row.attempt < value.lt
    return row[key] === value
  })
}

function find(rows: Map<string, Row>, where: Row) {
  return [...rows.values()].filter((row) => matches(row, where))
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => ({ role: where.id === member ? 'user' : 'admin', status: 'active' }))
Reflect.set(prisma.aiWorker, 'findMany', async ({ where, select: fields }: Row) => find(workers, where).map((row) => select(row, fields)))
Reflect.set(prisma.aiWorker, 'findFirst', async ({ where, select: fields }: Row) => {
  const [row] = find(workers, where)
  return row ? select(row, fields) : null
})
Reflect.set(prisma.aiWorker, 'create', async ({ data, select: fields }: Row) => select(addWorker({
  credentialHash: null, sessionHash: null, sessionExpiresAt: null, ...data,
}), fields))
Reflect.set(prisma.aiJob, 'findFirst', async ({ where, select: fields }: Row) => {
  const [row] = find(jobs, where)
  return row ? select(row, fields) : null
})

// In-memory stand-in for predicate/response tests. Track locking reads within a
// transaction, and make conditional writes atomic, without an external database.
Reflect.set(prisma, '$transaction', async (run: (tx: Row) => Promise<unknown>, options: Row) => {
  const workerLocks = new Set<string>()
  const fileLocks = new Set<string>()
  return run({
    $queryRaw: async (query: TemplateStringsArray | { sql: string; values: string[] }, ...params: string[]) => {
      assert.equal(options.isolationLevel, 'ReadCommitted')
      const sql = ('sql' in query ? query.sql : query.join('?')).replace(/\s+/g, ' ').trim()
      const values = 'sql' in query ? query.values : params
      if (sql.includes('FROM ai_workers')) {
        assert.equal(sql, 'SELECT id FROM ai_workers WHERE id = ? AND user_id = ? FOR UPDATE')
        const [id, userId] = values
        const rows = find(workers, { id, userId })
        for (const row of rows) workerLocks.add(row.id)
        return rows
      }
      assert.match(sql, /FROM files WHERE user_id = \? AND status = 'active' AND mime_type LIKE 'image\/%'/)
      assert.match(sql, /ORDER BY id ASC LIMIT \? FOR SHARE$/)
      const [userId, ...rest] = values
      const limit = Number(rest.pop())
      let eligible = find(files, { userId, status: 'active' }).filter((file) => file.mimeType.startsWith('image/'))
      if (sql.includes('id >')) eligible = eligible.filter((file) => file.id > rest[0])
      if (sql.includes('AND id IN') || sql.includes('AND id =')) eligible = eligible.filter((file) => rest.includes(file.id))
      const rows = eligible.sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit)
      for (const row of rows) fileLocks.add(row.id)
      return rows
    },
    aiWorker: {
      findFirst: prisma.aiWorker.findFirst,
      update: async ({ where, data, select: fields }: Row) => {
        const [row] = find(workers, where)
        assert.ok(row && workerLocks.has(row.id))
        return select(Object.assign(row, data), fields)
      },
    },
    aiJob: {
      findFirst: prisma.aiJob.findFirst,
      findMany: async ({ where, take, orderBy, select: fields }: Row) => {
        assert.equal(options.isolationLevel, 'RepeatableRead')
        if (fields.result) {
          assert.equal(where.task, 'image.classification')
          return find(jobs, where).map(row => select(row, fields))
        }
        assert.deepEqual(orderBy, [{ updatedAt: 'desc' }, { id: 'desc' }])
        return find(jobs, where).sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
          .slice(0, take).map((row) => select(row, fields))
      },
      groupBy: async ({ where }: Row) => {
        const counts = new Map<string, number>()
        for (const row of find(jobs, where)) counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
        return [...counts].map(([status, count]) => ({ status, _count: { _all: count } }))
      },
      createMany: async ({ data, skipDuplicates }: Row) => {
        assert.equal(skipDuplicates, true)
        assert.equal(workerLocks.size, 1)
        assert.ok(data.length <= 100)
        let count = 0
        for (const row of data) {
          assert.ok(fileLocks.has(row.fileId))
          const key = select(row, { fileId: true, task: true, modelId: true, modelRevision: true })
          if (find(jobs, key).length) continue
          addJob(row)
          count++
        }
        return { count }
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = find(jobs, where)
        assert.ok(where.status === 'leased' ? workerLocks.has(where.workerId) : where.status === 'failed')
        for (const row of rows) {
          assert.ok(where.status === 'leased' || fileLocks.has(row.fileId))
          Object.assign(row, data)
        }
        return { count: rows.length }
      },
    },
  })
})

let base: string
let server: ReturnType<ReturnType<typeof express>['listen']>
before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/system/ai', aiAdminRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/system/ai`
})
beforeEach(() => { workers.clear(); files.clear(); jobs.clear() })
after(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))

async function call(method: string, path: string, data?: unknown, token: string | null = adminToken) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  return { status: response.status, body: await response.json() as any, cache: response.headers.get('cache-control') }
}

test('admin routes reject anonymous, worker credential and non-admin requests', async () => {
  assert.equal((await call('GET', '/workers', undefined, null)).status, 401)
  assert.equal((await call('GET', '/workers', undefined, 'synthetic-worker-bearer')).status, 401)
  assert.equal((await call('GET', '/jobs', undefined, memberToken)).status, 403)
})

test('create returns a single enrollment secret; list and mutations are owner scoped', async () => {
  const foreign = addWorker({ userId: other })
  const start = Date.now()
  const created = await call('POST', '/workers', { ...workerInput, name: '  vision  ' })
  assert.equal(created.status, 201)
  assert.equal(created.cache, 'private, no-store')
  const { worker, enrollmentToken } = created.body
  assert.equal(worker.name, 'vision')
  assert.equal(worker.status, 'pending')
  assert.deepEqual(Object.keys(worker).sort(), ['createdAt', 'enrollmentExpiresAt', 'grants', 'id', 'lastSeenAt', 'maxConcurrency', 'name', 'status'])
  assert.deepEqual(worker.grants, [grant])
  const expiry = Date.parse(worker.enrollmentExpiresAt)
  assert.ok(expiry >= start + 900_000 && expiry <= Date.now() + 900_000)
  assert.equal(workers.get(worker.id)!.enrollmentHash, createHash('sha256').update(enrollmentToken).digest('hex'))
  assert.deepEqual((await call('GET', '/workers')).body, { workers: [worker] })
  assert.equal((await call('PATCH', `/workers/${foreign.id}`, { status: 'revoked' })).status, 404)
  assert.equal((await call('PATCH', `/workers/${worker.id}`, { status: 'active' })).status, 409)
  for (const input of [{ name: ' ' }, { name: 'x'.repeat(81) }, { grants: [] }, { grants: [{ ...grant, modelId: '/start' }] }, { grants: [{ ...grant, modelRevision: 'bad rev' }] }, { maxConcurrency: 9 }, { maxConcurrency: 1.5 }]) {
    assert.equal((await call('POST', '/workers', { ...workerInput, ...input })).status, 400)
  }
  const revoked = await call('PATCH', `/workers/${worker.id}`, { status: 'revoked' })
  assert.equal(revoked.body.worker.enrollmentExpiresAt, null)
  assert.equal(workers.get(worker.id)!.enrollmentHash, null)
})

test('enqueue scopes workers and active images, deduplicates concurrent batches by exact profile', async () => {
  const worker = addWorker()
  const sameProfile = addWorker()
  const caseVariant = addWorker({ grants: [{ ...grant, modelId: 'local/vision' }] })
  const revisionVariant = addWorker({ grants: [{ ...grant, modelRevision: 'V1' }] })
  const foreign = addWorker({ userId: other })
  const valid = addFile()
  const fileIds = [valid.id, valid.id, addFile({ userId: other }).id, addFile({ status: 'deleted' }).id,
    addFile({ mimeType: 'imagefake/png' }).id, addFile({ mimeType: 'video/mp4' }).id, randomUUID()]
  const send = (workerId: string, ids = fileIds) => call('POST', '/jobs', { workerId, grant: workers.get(workerId)!.grants[0], fileIds: ids })
  assert.equal((await send(foreign.id)).status, 404)
  assert.equal((await send(worker.id, [])).status, 400)
  assert.equal((await send(worker.id, Array(101).fill(valid.id))).status, 400)
  const results = await Promise.all([send(worker.id), send(sameProfile.id)])
  assert.ok(results.every((result) => result.status === 202))
  assert.deepEqual(results.map((result) => result.body.queued).sort(), [0, 1])
  assert.deepEqual((await send(caseVariant.id)).body, { queued: 1 })
  assert.deepEqual((await send(revisionVariant.id)).body, { queued: 1 })
  assert.equal(jobs.size, 3)
  for (const job of jobs.values()) {
    assert.equal(job.fileId, valid.id)
    assert.equal(job.userId, owner)
    assert.equal(job.workerId, null)
  }
})

test('backfill advances by file ID despite duplicates and a removed cursor file', async () => {
  const worker = addWorker()
  const imageIds = Array.from({ length: 101 }, (_, i) => `12345678-abcd-4000-8000-${String(i).padStart(12, '0')}`)
  for (const id of imageIds.slice().reverse()) addFile({ id })
  addFile({ userId: other })
  addJob({ fileId: imageIds[0], status: 'completed', result: { labels: [{ label: 'keep', score: 1 }] } })
  const first = await call('POST', '/backfill', { grant, workerId: worker.id })
  assert.equal(first.status, 202)
  assert.deepEqual(first.body, { queued: 99, nextCursor: imageIds[99] })
  assert.deepEqual((await call('POST', '/backfill', { grant, workerId: worker.id })).body, { queued: 0, nextCursor: imageIds[99] })
  files.delete(first.body.nextCursor)
  const second = await call('POST', '/backfill', { grant, workerId: worker.id, cursor: first.body.nextCursor })
  assert.deepEqual(second.body, { queued: 1, nextCursor: null })
  assert.deepEqual((await call('POST', '/backfill', { grant, workerId: worker.id, cursor: imageIds[100] })).body, { queued: 0, nextCursor: null })
  assert.equal([...jobs.values()].find((job) => job.fileId === imageIds[0])!.result.labels[0].label, 'keep')
})

test('job list counts all matching jobs but returns only the newest 50; detail and retry cannot cross owners', async () => {
  const worker = addWorker()
  for (let i = 0; i < 51; i++) addJob({ updatedAt: new Date(i) })
  const otherProfile = addJob({ modelId: 'local/vision' })
  const foreign = addJob({ userId: other, fileId: addFile({ userId: other }).id, status: 'failed' })
  const foreignWorker = addWorker({ userId: other })
  const mismatched = addJob({ fileId: addFile({ userId: other }).id, status: 'failed' })
  const failed = addJob({ status: 'failed', attempt: 3, workerId: worker.id, leaseHash: 'old-hash', errorCode: 'TEMPORARY' })
  const filtered = await call('GET', `/jobs?workerId=${worker.id}`)
  assert.deepEqual(filtered.body.counts, { queued: 51, leased: 0, completed: 0, failed: 1 })
  assert.equal(filtered.body.jobs.length, 50)
  assert.equal(filtered.body.jobs[0].id, failed.id)
  assert.ok(filtered.body.jobs.every((job: Row) => job.id !== otherProfile.id))
  assert.equal((await call('GET', '/jobs')).body.counts.queued, 52)
  assert.equal((await call('GET', `/jobs?workerId=${foreignWorker.id}`)).status, 404)
  assert.equal((await call('GET', `/jobs?workerId=${worker.id}&workerId=${foreignWorker.id}`)).status, 400)
  for (const job of [mismatched, foreign]) {
    assert.equal((await call('GET', `/jobs/${job.id}`)).status, 404)
    assert.equal((await call('POST', `/jobs/${job.id}/retry`)).status, 404)
  }
  const detail = await call('GET', `/jobs/${failed.id}`)
  assert.deepEqual(Object.keys(detail.body.job).sort(), ['attempt', 'errorCode', 'fileId', 'id', 'modelId', 'modelRevision', 'result', 'status', 'task', 'updatedAt'])
  const retried = await Promise.all([call('POST', `/jobs/${failed.id}/retry`), call('POST', `/jobs/${failed.id}/retry`)])
  assert.deepEqual(retried.map((response) => response.status).sort(), [200, 409])
  assert.deepEqual(retried.find((response) => response.status === 200)!.body, { queued: 1 })
  assert.equal(failed.status, 'queued')
  assert.equal(failed.attempt, 0)
  assert.equal(failed.leaseHash, null)
  assert.equal(failed.errorCode, null)
})

test('face jobs require explicit grant and consent, including manual retry and backfill', async () => {
  const grants = [{ ...grant, task: 'face.analysis' }]
  const config = { ...workerInput, grants }
  assert.equal((await call('POST', '/workers', config)).status, 400)
  const worker = addWorker({ grants })
  const request = { workerId: worker.id, fileIds: [addFile().id] }
  assert.equal((await call('POST', '/jobs', request)).status, 400)
  assert.equal((await call('POST', '/backfill', { grant: grants[0], workerId: worker.id })).status, 400)
  assert.equal((await call('POST', '/jobs', { ...request, grant: grants[0] })).status, 400)
  const failed = addJob({ task: 'face.analysis', status: 'failed' })
  const retry = `/jobs/${failed.id}/retry`
  assert.equal((await call('POST', retry)).status, 400)
  assert.equal(failed.status, 'failed')
  assert.equal((await call('POST', retry, { faceConsent: true })).status, 200)
  assert.equal(failed.status, 'queued')
})

test('pause and revoke invalidate sessions and held leases without touching completion results', async () => {
  const worker = addWorker()
  const peer = addWorker()
  const lease = { status: 'leased', leaseHash: 'lease-hash', leaseExpiresAt: new Date() }
  const first = addJob({ ...lease, workerId: worker.id, attempt: 1 })
  const exhausted = addJob({ ...lease, workerId: worker.id, attempt: 3 })
  const otherLease = addJob({ ...lease, workerId: peer.id, attempt: 1 })
  const result = { labels: [{ label: 'still here', score: 0.5 }] }
  const complete = addJob({ ...lease, workerId: worker.id, status: 'completed', result })
  const patch = (status: string) => call('PATCH', `/workers/${worker.id}`, { status })
  assert.equal((await patch('paused')).body.worker.status, 'paused')
  assert.equal(worker.sessionHash, null)
  assert.equal(worker.sessionExpiresAt, null)
  assert.equal(worker.credentialHash, 'credential-hash')
  assert.equal(first.status, 'queued')
  assert.equal(first.attempt, 1)
  assert.equal(exhausted.status, 'failed')
  for (const job of [first, exhausted]) {
    assert.equal(job.workerId, null)
    assert.equal(job.leaseHash, null)
    assert.equal(job.leaseExpiresAt, null)
  }
  assert.equal((await patch('active')).body.worker.status, 'active')
  const last = addJob({ ...lease, workerId: worker.id, attempt: 2 })
  assert.equal((await patch('revoked')).body.worker.status, 'revoked')
  assert.equal(last.status, 'queued')
  assert.equal(last.leaseHash, null)
  assert.equal(worker.credentialHash, null)
  assert.equal((await patch('active')).status, 409)
  assert.equal((await patch('revoked')).status, 200)
  assert.equal(otherLease.status, 'leased')
  assert.deepEqual((await call('GET', `/jobs/${complete.id}`)).body.job.result, result)
  assert.equal((await call('POST', `/jobs/${complete.id}/retry`)).status, 409)
  assert.equal((await call('POST', '/jobs', { grant, workerId: worker.id, fileIds: [first.fileId] })).status, 409)
})
