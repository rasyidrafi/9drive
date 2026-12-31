import { afterAll, beforeAll, beforeEach, spyOn, test } from 'bun:test'
import { Prisma } from '@prisma/client'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import express from 'express'
import type { GroupingEvidenceClient } from '../src/modules/workers/grouping-evidence.js'

const TOKEN = 'grouping-evidence-worker-token'
const WORKER_ID = randomUUID()
const OWNER_ID = randomUUID()
const OTHER_USER_ID = randomUUID()
const OTHER_WORKER_ID = randomUUID()

Object.assign(process.env, {
  DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  AI_ENABLED: 'true',
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { tokenHash } = require('../src/modules/workers/runtime.js') as typeof import('../src/modules/workers/runtime.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const groupingEvidence = await import('../src/modules/workers/grouping-evidence.js')
const { claimFrom } = await import('../src/modules/processing-worker/protocol.js')
const { GROUPING_EVIDENCE_UNAVAILABLE_ERROR, detachedGroupingJobData, sweepExpiredGroupingEvidence,
  deleteDetachedGroupingEvidence, deleteDetachedGroupingEvidenceForJobs, readDetachedGroupingParams,
  DETACHED_GROUPING_EXECUTION_MODES } = groupingEvidence

type Row = Record<string, any>
type EvidenceRow = { jobId: string; params: unknown; expiresAt: Date; createdAt: Date }

const workers = new Map<string, Row>()
const jobs = new Map<string, Row>()
const evidence = new Map<string, EvidenceRow>()
let currentWorker: Row
let evidenceReads: string[] = []
let root: string
let base: string
let server: Server

function matchesWhere(row: Row, where: Row | undefined): boolean {
  if (where === undefined) return true
  for (const [key, condition] of Object.entries(where)) {
    if (condition === undefined) continue
    if (key === 'AND') {
      if (!(condition as Row[]).every(clause => matchesWhere(row, clause))) return false
      continue
    }
    if (key === 'OR') {
      if (!(condition as Row[]).some(clause => matchesWhere(row, clause))) return false
      continue
    }
    const value = row[key]
    if (condition === null) {
      if (value !== null) return false
      continue
    }
    if (typeof condition === 'object' && !(condition instanceof Date) && !Array.isArray(condition)) {
      if ('in' in condition && !condition.in.includes(value)) return false
      if ('notIn' in condition && condition.notIn.includes(value)) return false
      if ('not' in condition) {
        if (condition.not === Prisma.DbNull) {
          if (value === null) return false
        } else if (value === condition.not) return false
      }
      if ('gt' in condition && !(value instanceof Date && value > condition.gt)) return false
      if ('lte' in condition && !(value instanceof Date && value <= condition.lte)) return false
      if ('lt' in condition && !(value instanceof Date && value < condition.lt)) return false
      continue
    }
    if (value instanceof Date && condition instanceof Date) {
      if (value.getTime() !== condition.getTime()) return false
    } else if (value !== condition) return false
  }
  return true
}

function matchesEvidenceWhere(row: EvidenceRow, where: Row | undefined): boolean {
  if (where === undefined) return true
  if (where.jobId !== undefined) {
    if (typeof where.jobId === 'string') {
      if (row.jobId !== where.jobId) return false
    } else if (!where.jobId.in.includes(row.jobId)) return false
  }
  if (where.expiresAt?.lte !== undefined && !(row.expiresAt <= where.expiresAt.lte)) return false
  if (where.job !== undefined) {
    const jobWhere = where.job.is ?? where.job
    const job = jobs.get(row.jobId)
    if (!job || !matchesWhere(job, jobWhere)) return false
  }
  return true
}

function applyData(row: Row, data: Row) {
  for (const [key, value] of Object.entries(data)) {
    if (key === 'attempt' && value !== null && typeof value === 'object' && 'increment' in value) {
      row.attempt += Number((value as Row).increment)
    } else {
      row[key] = value === Prisma.DbNull ? null : value
    }
  }
}

const db = {
  $queryRaw: async () => [{ id: currentWorker.id }],
  registeredWorker: {
    findFirst: async ({ where }: Row) => {
      const row = [...workers.values()].find(worker =>
        (where.id === undefined || worker.id === where.id) &&
        (where.userId === undefined || worker.userId === where.userId) &&
        (where.credentialHash === undefined || worker.credentialHash === where.credentialHash) &&
        (where.status === undefined || worker.status === where.status) &&
        (where.managedKey === undefined || worker.managedKey === where.managedKey) &&
        (where.user?.status === undefined || worker.user.status === where.user.status))
      return row === undefined ? null : { ...row, user: row.user }
    },
  },
  processingJob: {
    findFirst: async ({ where }: Row) => {
      const row = [...jobs.values()].find(job => matchesWhere(job, where))
      return row === undefined ? null : { ...row }
    },
    findUnique: async ({ where }: Row) => {
      const row = jobs.get(where.id)
      return row === undefined ? null : { ...row }
    },
    findUniqueOrThrow: async ({ where }: Row) => {
      const row = jobs.get(where.id)
      if (row === undefined) throw new Error('Job not found')
      return { ...row }
    },
    findMany: async (query: Row) => {
      const matched = [...jobs.values()].filter(job => matchesWhere(job, query.where))
      matched.sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime() ||
        left.id.localeCompare(right.id))
      const start = query.cursor === undefined ? 0 : matched.findIndex(job => job.id === query.cursor.id) + 1
      return matched.slice(start, start + query.take).map(row => ({ ...row }))
    },
    updateMany: async ({ where, data }: Row) => {
      let count = 0
      for (const job of jobs.values()) {
        if (!matchesWhere(job, where)) continue
        applyData(job, data)
        count++
      }
      return { count }
    },
    count: async ({ where }: Row) => [...jobs.values()].filter(job => matchesWhere(job, where)).length,
    deleteMany: async ({ where }: Row) => {
      let count = 0
      for (const [id, job] of jobs) {
        if (!matchesWhere(job, where)) continue
        jobs.delete(id)
        count++
      }
      return { count }
    },
  },
  processingGroupingEvidence: {
    findUnique: async ({ where }: Row) => {
      evidenceReads.push(where.jobId)
      const row = evidence.get(where.jobId)
      return row === undefined ? null : { ...row }
    },
    findMany: async (query: Row) => {
      const matched = [...evidence.values()].filter(row => matchesEvidenceWhere(row, query.where))
      matched.sort((left, right) => left.expiresAt.getTime() - right.expiresAt.getTime())
      return matched.slice(0, query.take).map(row => ({ jobId: row.jobId }))
    },
    deleteMany: async ({ where }: Row) => {
      let count = 0
      for (const [jobId, row] of evidence) {
        if (!matchesEvidenceWhere(row, where)) continue
        evidence.delete(jobId)
        count++
      }
      return { count }
    },
  },
}
const helperDb = db as unknown as GroupingEvidenceClient

function addWorker(overrides: Row = {}) {
  const now = new Date()
  currentWorker = {
    id: WORKER_ID,
    userId: OWNER_ID,
    name: 'Grouping fixture worker',
    status: 'active',
    managedKey: null,
    credentialHash: tokenHash(TOKEN),
    processingGrants: ['people.grouping'],
    processingTasks: ['people.grouping'],
    processingHeartbeatAt: now,
    processingConcurrency: 1,
    processingResources: null,
    processingCapabilities: {
      tasks: [{ task: 'people.grouping', concurrency: 1, maxInputBytes: '67108864', outputFormats: ['json'] }],
    },
    user: { status: 'active', role: 'admin' },
    ...overrides,
  }
  workers.set(currentWorker.id, currentWorker)
  return currentWorker
}

function addJob(overrides: Row = {}) {
  const now = new Date()
  const expiresAt = overrides.expiresAt ?? new Date(now.getTime() + 60_000)
  const job = {
    id: randomUUID(),
    userId: OWNER_ID,
    task: 'people.grouping',
    status: 'queued',
    executionMode: 'external-only',
    params: {},
    result: null,
    inputBytes: 10n,
    priority: 1,
    workerId: null,
    targetWorkerId: null,
    leaseHash: null,
    leaseExpiresAt: null,
    attempt: 0,
    progressPercent: null,
    etaAt: null,
    errorCode: null,
    createdAt: now,
    queuedAt: now,
    startedAt: null,
    processingFinishedAt: null,
    completedAt: null,
    updatedAt: now,
    expiresAt,
    ...overrides,
  }
  jobs.set(job.id, job)
  return job
}

function addEvidence(job: Row, params: unknown, expiresAt = job.expiresAt) {
  const row = { jobId: job.id, params, expiresAt, createdAt: new Date() }
  evidence.set(job.id, row)
  return row
}

function detachedJob(params: unknown, overrides: Row = {}) {
  const job = addJob({
    executionMode: DETACHED_GROUPING_EXECUTION_MODES['external-only'],
    params: {},
    ...overrides,
  })
  addEvidence(job, params, overrides.expiresAt ?? job.expiresAt)
  return job
}

async function claim(options: { token?: string } = {}) {
  const response = await fetch(`${base}/claim`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${options.token ?? TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: '{}',
  })
  const text = await response.text()
  return { status: response.status, text, json: () => JSON.parse(text) as Row }
}

function legacyClaimMatches(job: Row, worker: Row, tasks: readonly string[], now: Date) {
  return job.status === 'queued' && job.userId === worker.userId && tasks.includes(job.task) &&
    (job.targetWorkerId === null || job.targetWorkerId === worker.id) &&
    (job.executionMode === 'external-only' ||
      (job.executionMode === 'specific' && job.targetWorkerId === worker.id)) &&
    job.expiresAt > now
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'grouping-evidence-'))
  process.env.RENDITION_ROOT = root
  const { processingRouter } = require('../src/modules/workers/processing.routes.js') as typeof import('../src/modules/workers/processing.routes.js')
  Reflect.set(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => run(db))
  Reflect.set(prisma.registeredWorker, 'findFirst', db.registeredWorker.findFirst)
  Reflect.set(prisma.processingJob, 'findFirst', db.processingJob.findFirst)
  Reflect.set(prisma.processingJob, 'findUnique', db.processingJob.findUnique)
  Reflect.set(prisma.processingJob, 'findUniqueOrThrow', db.processingJob.findUniqueOrThrow)
  Reflect.set(prisma.processingJob, 'findMany', db.processingJob.findMany)
  Reflect.set(prisma.processingJob, 'updateMany', db.processingJob.updateMany)
  Reflect.set(prisma.processingJob, 'deleteMany', db.processingJob.deleteMany)
  Reflect.set(prisma.processingJob, 'count', db.processingJob.count)
  Reflect.set(prisma.processingGroupingEvidence, 'findUnique', db.processingGroupingEvidence.findUnique)
  Reflect.set(prisma.processingGroupingEvidence, 'findMany', db.processingGroupingEvidence.findMany)
  Reflect.set(prisma.processingGroupingEvidence, 'deleteMany', db.processingGroupingEvidence.deleteMany)
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use('/worker/v2/processing', processingRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  base = `http://127.0.0.1:${address.port}/worker/v2/processing`
})

beforeEach(() => {
  workers.clear()
  jobs.clear()
  evidence.clear()
  evidenceReads = []
  addWorker()
})

afterAll(async () => {
  server.closeAllConnections()
  await new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve())
  })
  await rm(root, { recursive: true, force: true })
})

test('detached grouping data is immutable and uses versioned modes excluded by the previous claim query', () => {
  const payload = { request: { scope: { snapshot: 'fixture' }, book: { people: {}, faces: {} }, input: {} } }
  const expiresAt = new Date(Date.now() + 60_000)
  const external = detachedGroupingJobData({
    mode: 'external-only', targetWorkerId: null, params: payload, expiresAt,
  })
  assert.equal(external.executionMode, 'grouping-external-v2')
  assert.equal(external.executionMode.length <= 24, true)
  assert.equal(external.targetWorkerId, null)
  assert.deepEqual(external.params, {})
  assert.deepEqual(external.groupingEvidence.create.params, payload)
  assert.equal(external.groupingEvidence.create.expiresAt, expiresAt)

  const specific = detachedGroupingJobData({
    mode: 'specific', targetWorkerId: WORKER_ID, params: payload, expiresAt,
  })
  assert.equal(specific.executionMode, 'grouping-specific-v2')
  assert.equal(specific.targetWorkerId, WORKER_ID)
  assert.deepEqual(specific.params, {})

  assert.throws(() => detachedGroupingJobData({
    mode: 'external-only', targetWorkerId: null, params: {}, expiresAt,
  }), /Invalid grouping evidence/)
  assert.throws(() => detachedGroupingJobData({
    mode: 'specific', targetWorkerId: null, params: payload, expiresAt,
  }), /Invalid grouping target/)
  assert.throws(() => detachedGroupingJobData({
    mode: 'external-only', targetWorkerId: WORKER_ID, params: payload, expiresAt,
  }), /Invalid grouping target/)

  const now = new Date()
  const worker = { id: WORKER_ID, userId: OWNER_ID }
  for (const executionMode of Object.values(DETACHED_GROUPING_EXECUTION_MODES)) {
    const job = addJob({ executionMode, targetWorkerId: executionMode.endsWith('specific-v2') ? WORKER_ID : null })
    assert.equal(legacyClaimMatches(job, worker, ['people.grouping'], now), false)
  }
  assert.equal(legacyClaimMatches(addJob({ executionMode: 'external-only' }), worker, ['people.grouping'], now), true)
  assert.equal(legacyClaimMatches(addJob({ executionMode: 'specific', targetWorkerId: WORKER_ID }),
    worker, ['people.grouping'], now), true)
})

test('only the authorized winning detached claim loads one exact payload and keeps wire shape', async () => {
  const firstPayload = { request: { scope: { snapshot: 'one' }, book: { faces: { a: 'b' } }, input: { target: 'x' } } }
  const secondPayload = { request: { scope: { snapshot: 'two' }, book: { faces: { c: 'd' } }, input: { target: 'y' } } }
  const baseTime = new Date()
  const first = detachedJob(firstPayload, { createdAt: new Date(baseTime.getTime() + 10) })
  const second = detachedJob(secondPayload, { createdAt: new Date(baseTime.getTime() + 20) })
  addJob({ executionMode: 'external-only', params: { request: { legacy: true } },
    createdAt: new Date(baseTime.getTime() + 30) })

  const claimed = await claim()
  assert.equal(claimed.status, 200)
  const response = claimed.json()
  const job = response.job as Row
  assert.equal(job.id, first.id)
  assert.equal(job.task, 'people.grouping')
  assert.deepEqual(job.params, firstPayload)
  assert.deepEqual(Object.keys(job), ['id', 'task', 'leaseToken', 'params', 'inputBytes', 'priority'])
  assert.deepEqual(claimFrom(response), {
    id: job.id, task: job.task, leaseToken: job.leaseToken, params: job.params,
    inputBytes: job.inputBytes, priority: job.priority,
  })
  assert.deepEqual(evidenceReads, [first.id])
  assert.deepEqual(jobs.get(first.id)?.params, {})
  assert.equal(jobs.get(first.id)?.status, 'leased')
  assert.equal(jobs.get(second.id)?.status, 'queued')
  assert.equal(evidence.has(first.id), true)
  assert.equal(evidence.has(second.id), true)
})

test('legacy inline and detached claims deliver identical SDK payloads', async () => {
  addWorker({ processingConcurrency: 2 })
  const payload = { request: { scope: { snapshot: 'parity' }, book: { faces: { f: 'v' } },
    input: { target: 't', vectors: [], active: [], complete: false } } }
  const legacy = addJob({ params: payload })
  const detached = detachedJob(payload)

  const first = (await claim()).json().job as Row
  const second = (await claim()).json().job as Row
  const byId = new Map([[first.id, first], [second.id, second]])
  const legacyJob = byId.get(legacy.id)
  const detachedJobResponse = byId.get(detached.id)
  assert.ok(legacyJob && detachedJobResponse)
  assert.deepEqual(detachedJobResponse.params, payload)
  assert.deepEqual(legacyJob.params, payload)
  const normalized = (job: Row) => ({ ...job, id: 'id', leaseToken: 'lease' })
  assert.deepEqual(normalized(detachedJobResponse), normalized(legacyJob))
  assert.deepEqual(Object.keys(detachedJobResponse), Object.keys(legacyJob))
  assert.deepEqual(evidenceReads, [detached.id])
})

test('owner, specific target, capability, expiry and authentication checks also fence detached claims', async () => {
  const payload = { request: { scope: { snapshot: 'checks' } } }
  detachedJob(payload, { userId: OTHER_USER_ID })
  assert.deepEqual((await claim()).json(), { job: null })
  assert.equal(evidenceReads.length, 0)

  jobs.clear()
  evidence.clear()
  detachedJob(payload, { executionMode: DETACHED_GROUPING_EXECUTION_MODES.specific, targetWorkerId: OTHER_WORKER_ID })
  assert.deepEqual((await claim()).json(), { job: null })
  assert.equal(evidenceReads.length, 0)

  jobs.clear()
  evidence.clear()
  const specific = detachedJob(payload, {
    executionMode: DETACHED_GROUPING_EXECUTION_MODES.specific, targetWorkerId: WORKER_ID,
  })
  const claimed = (await claim()).json().job as Row
  assert.equal(claimed.id, specific.id)
  assert.deepEqual(claimed.params, payload)

  jobs.clear()
  evidence.clear()
  evidenceReads = []
  const expired = detachedJob(payload, { expiresAt: new Date(Date.now() - 1_000) })
  assert.deepEqual((await claim()).json(), { job: null })
  assert.equal(jobs.get(expired.id)?.status, 'queued')
  assert.equal(evidenceReads.length, 0)

  jobs.clear()
  evidence.clear()
  evidenceReads = []
  addWorker({ processingCapabilities: {
    tasks: [{ task: 'people.grouping', concurrency: 1, maxInputBytes: '1', outputFormats: ['json'] }],
  } })
  const tooLarge = detachedJob(payload, { inputBytes: 10n })
  assert.deepEqual((await claim()).json(), { job: null })
  assert.equal(jobs.get(tooLarge.id)?.status, 'queued')
  assert.equal(evidenceReads.length, 0)

  assert.equal((await claim({ token: 'invalid-token' })).status, 401)
})

test('missing or malformed detached payload fails closed without leasing or returning empty params', async () => {
  const missing = addJob({
    executionMode: DETACHED_GROUPING_EXECUTION_MODES['external-only'],
    params: {},
  })
  const missingResult = await claim()
  assert.equal(missingResult.status, 200)
  assert.deepEqual(missingResult.json(), { job: null })
  const failed = jobs.get(missing.id)
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.errorCode, GROUPING_EVIDENCE_UNAVAILABLE_ERROR)
  assert.equal(failed?.leaseHash, null)
  assert.equal(failed?.leaseExpiresAt, null)
  assert.equal(failed?.workerId, null)
  assert.equal(failed?.params && Object.keys(failed.params).length, 0)
  assert.deepEqual(evidenceReads, [missing.id])

  jobs.clear()
  evidence.clear()
  evidenceReads = []
  const malformed = detachedJob({})
  assert.deepEqual((await claim()).json(), { job: null })
  assert.equal(jobs.get(malformed.id)?.status, 'failed')
  assert.equal(jobs.get(malformed.id)?.leaseHash, null)
  assert.equal(evidence.has(malformed.id), false)

  jobs.clear()
  evidence.clear()
  evidenceReads = []
  const corrupt = detachedJob(null)
  const goodPayload = { request: { scope: { snapshot: 'good' } } }
  const good = detachedJob(goodPayload, { createdAt: new Date(Date.now() + 1_000) })
  const claimed = (await claim()).json().job as Row
  assert.equal(claimed.id, good.id)
  assert.deepEqual(claimed.params, goodPayload)
  assert.equal(jobs.get(corrupt.id)?.status, 'failed')
  assert.equal(jobs.get(corrupt.id)?.leaseHash, null)
  assert.deepEqual(evidenceReads, [corrupt.id, good.id])
})

test('terminal deletion and bounded expiry sweep remove detached rows without dropping renewed live jobs', async () => {
  const now = new Date()
  const past = (ms: number) => new Date(now.getTime() - ms)
  const addDead = (created: Date, overrides: Row = {}) => {
    const job = addJob({ expiresAt: past(1_000), createdAt: created, ...overrides })
    addEvidence(job, { request: { dead: job.id } }, past(1_000))
    return job
  }
  const deadOne = addDead(past(5_000))
  const deadTwo = addDead(past(4_000), { status: 'leased', workerId: WORKER_ID })
  const deadThree = addDead(past(3_000), { status: 'completed', expiresAt: new Date(now.getTime() + 60_000) })
  const deadFour = addDead(past(2_000), { status: 'failed' })
  const renewed = addJob({ expiresAt: new Date(now.getTime() + 60_000), createdAt: past(6_000) })
  addEvidence(renewed, { request: { live: true } }, past(3_000))
  const future = detachedJob({ request: { future: true } }, { expiresAt: new Date(now.getTime() + 60_000) })

  const first = await sweepExpiredGroupingEvidence({ db: helperDb, now, limit: 2 })
  assert.equal(first, 2)
  assert.equal(evidence.has(deadOne.id), false)
  assert.equal(evidence.has(deadTwo.id), false)
  assert.equal(evidence.has(renewed.id), true)
  assert.equal(evidence.has(future.id), true)

  const second = await sweepExpiredGroupingEvidence({ db: helperDb, now, limit: 2 })
  assert.equal(second, 2)
  assert.equal(evidence.has(deadThree.id), false)
  assert.equal(evidence.has(deadFour.id), false)
  assert.equal(evidence.has(renewed.id), true)
  assert.equal(evidence.has(future.id), true)
  assert.equal(await sweepExpiredGroupingEvidence({ db: helperDb, now, limit: 2 }), 0)

  assert.equal(await deleteDetachedGroupingEvidence({ db: helperDb, jobId: renewed.id }), 1)
  assert.equal(evidence.has(renewed.id), false)
  assert.equal(await deleteDetachedGroupingEvidenceForJobs({ db: helperDb, jobIds: [future.id, future.id] }), 1)
  assert.equal(evidence.has(future.id), false)
  assert.equal(await deleteDetachedGroupingEvidenceForJobs({ db: helperDb, jobIds: [] }), 0)

  evidence.set('malformed', { jobId: 'malformed', params: {}, expiresAt: now, createdAt: now })
  assert.equal(await readDetachedGroupingParams({ db: helperDb, jobId: 'malformed' }), null)
})

test('grouping dispatch atomically creates detached evidence in external and specific modes', async () => {
  const { dispatch } = await import('../src/modules/workers/dispatch.js')
  const created: Row[] = []
  const routing = spyOn(prisma.workerPolicy, 'findUnique').mockResolvedValue(null as never)
  const packet = spyOn(prisma, '$queryRaw').mockResolvedValue([{ packet: 1_048_576n }] as never)
  const create = spyOn(prisma.processingJob, 'create').mockImplementation((async ({ data }: Row) => {
    created.push(data)
    return data as never
  }) as unknown as typeof prisma.processingJob.create)
  const completed = { status: 'completed', leaseExpiresAt: null, result: { ok: true },
    expiresAt: new Date(Date.now() + 60_000) }
  const find = spyOn(prisma.processingJob, 'findUniqueOrThrow').mockResolvedValue(completed as never)
  const request = { scope: { snapshot: 'dispatch' }, book: { people: {}, faces: {} },
    input: { target: 't', vectors: [], active: [], complete: false } }
  const signal = AbortSignal.timeout(5_000)
  try {
    assert.deepEqual(await dispatch({ userId: OWNER_ID, task: 'people.grouping', signal, params: { request } }),
      { ok: true })
    assert.equal(created.length, 1)
    const external = created[0]!
    assert.equal(external.executionMode, DETACHED_GROUPING_EXECUTION_MODES['external-only'])
    assert.equal(external.targetWorkerId, null)
    assert.deepEqual(external.params, {})
    assert.deepEqual(external.groupingEvidence.create.params, { request })
    assert.equal(external.groupingEvidence.create.expiresAt instanceof Date, true)

    routing.mockResolvedValue({ routing: JSON.stringify({
      'people.grouping': { mode: 'specific', workerId: WORKER_ID },
    }) } as never)
    assert.deepEqual(await dispatch({ userId: OWNER_ID, task: 'people.grouping', signal, params: { request } }),
      { ok: true })
    assert.equal(created.length, 2)
    const specific = created[1]!
    assert.equal(specific.executionMode, DETACHED_GROUPING_EXECUTION_MODES.specific)
    assert.equal(specific.targetWorkerId, WORKER_ID)
    assert.deepEqual(specific.params, {})
    assert.deepEqual(specific.groupingEvidence.create.params, { request })
  } finally {
    find.mockRestore()
    create.mockRestore()
    packet.mockRestore()
    routing.mockRestore()
  }
})

test('full dispatch to claim and complete preserves wire payload and removes detached evidence', async () => {
  const { dispatch } = await import('../src/modules/workers/dispatch.js')
  const routing = spyOn(prisma.workerPolicy, 'findUnique').mockResolvedValue(null as never)
  const packet = spyOn(prisma, '$queryRaw').mockResolvedValue([{ packet: 1_048_576n }] as never)
  const create = spyOn(prisma.processingJob, 'create').mockImplementation((async ({ data }: Row) => {
    const now = new Date()
    const job = {
      id: data.id, userId: data.userId, task: data.task, status: 'queued',
      executionMode: data.executionMode, params: data.params, result: null,
      inputBytes: data.inputBytes, priority: data.priority ?? 2, workerId: null,
      targetWorkerId: data.targetWorkerId ?? null, leaseHash: null, leaseExpiresAt: null,
      attempt: data.attempt ?? 0, progressPercent: null, etaAt: null, errorCode: null,
      createdAt: now, queuedAt: now, startedAt: null, processingFinishedAt: null,
      completedAt: null, updatedAt: now, expiresAt: data.expiresAt,
      sourceFileId: data.sourceFileId ?? null, sourceVersion: data.sourceVersion ?? null,
    }
    jobs.set(job.id, job)
    if (data.groupingEvidence?.create !== undefined) {
      evidence.set(job.id, { jobId: job.id, params: data.groupingEvidence.create.params,
        expiresAt: data.groupingEvidence.create.expiresAt, createdAt: now })
    }
    return job as never
  }) as unknown as typeof prisma.processingJob.create)
  const request = { scope: { snapshot: 'full-wire' }, book: { people: {}, faces: {} },
    input: { target: 't', vectors: [], active: [], complete: false } }
  const dispatched = dispatch({ userId: OWNER_ID, task: 'people.grouping', params: { request },
    signal: AbortSignal.timeout(5_000) })
  void dispatched.catch(() => undefined)
  try {
    for (let index = 0; index < 100 && jobs.size === 0; index++) await delay(5)
    assert.equal(jobs.size, 1)
    const row = [...jobs.values()][0]!
    assert.equal(row.executionMode, DETACHED_GROUPING_EXECUTION_MODES['external-only'])
    assert.deepEqual(row.params, {})
    assert.deepEqual(evidence.get(row.id)?.params, { request })

    const claimed = await claim()
    assert.equal(claimed.status, 200)
    const wire = claimed.json()
    const job = wire.job as Row
    assert.equal(job.id, row.id)
    assert.deepEqual(job.params, { request })
    assert.deepEqual(claimFrom(wire)?.params, { request })
    assert.deepEqual(evidenceReads, [row.id])

    const completed = await fetch(`${base}/jobs/${row.id}/complete`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'X-Worker-Lease': job.leaseToken,
        'Content-Type': 'application/json' },
      body: JSON.stringify({ result: { scope: request.scope, pairing: null } }),
    })
    assert.equal(completed.status, 200)
    assert.equal(evidence.has(row.id), false)
    assert.deepEqual(await dispatched, { scope: request.scope, pairing: null })
    const finalRow = jobs.get(row.id)
    assert.equal(finalRow?.status, 'completed')
    assert.deepEqual(finalRow?.params, {})
    assert.equal(finalRow?.result, null)
    assert.equal(evidence.has(row.id), false)
  } finally {
    create.mockRestore()
    packet.mockRestore()
    routing.mockRestore()
  }
})

test('worker fail terminal endpoint deletes detached evidence promptly', async () => {
  const payload = { request: { scope: { snapshot: 'fail' } } }
  const job = detachedJob(payload)
  const claimed = (await claim()).json().job as Row
  const response = await fetch(`${base}/jobs/${job.id}/fail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${TOKEN}`, 'X-Worker-Lease': claimed.leaseToken,
      'Content-Type': 'application/json' },
    body: '{}',
  })
  assert.equal(response.status, 200)
  assert.equal(jobs.get(job.id)?.status, 'failed')
  assert.equal(evidence.has(job.id), false)
})

test('processing cleanup deletes detached evidence promptly and sweeps expired rows without dropping live jobs', async () => {
  const { cleanupProcessing } = await import('../src/modules/workers/processing-cleanup.js')
  const now = new Date()
  const past = (milliseconds: number) => new Date(now.getTime() - milliseconds)
  const future = new Date(now.getTime() + 60_000)
  const expiredQueued = detachedJob({ request: { id: 'expired' } },
    { expiresAt: past(1_000), createdAt: past(5_000) })
  const expiredCompleted = detachedJob({ request: { id: 'done' } },
    { status: 'completed', result: { ok: true }, expiresAt: past(1_000), createdAt: past(4_000) })
  const legacy = addJob({ status: 'completed', params: { request: { legacy: true } }, result: { ok: true },
    expiresAt: past(1_000), createdAt: past(3_000) })
  const terminalFuture = detachedJob({ request: { id: 'terminal' } },
    { status: 'completed', result: { ok: true }, expiresAt: future, createdAt: past(2_000) })
  evidence.set(terminalFuture.id, { ...evidence.get(terminalFuture.id)!, expiresAt: past(1_000) })
  const liveRenewed = detachedJob({ request: { id: 'live' } },
    { expiresAt: future, createdAt: past(2_500) })
  evidence.set(liveRenewed.id, { ...evidence.get(liveRenewed.id)!, expiresAt: past(1_000) })
  const liveFuture = detachedJob({ request: { id: 'future' } }, { expiresAt: future })
  const abandon = spyOn(prisma.privateArtifact, 'updateMany').mockResolvedValue({ count: 0 } as never)
  try {
    await cleanupProcessing()
    assert.equal(jobs.get(expiredQueued.id)?.status, 'cancelled')
    assert.equal(jobs.get(expiredQueued.id)?.errorCode, 'PRODUCER_EXPIRED')
    assert.equal(evidence.has(expiredQueued.id), false)
    assert.equal(jobs.get(expiredCompleted.id)?.result, null)
    assert.deepEqual(jobs.get(expiredCompleted.id)?.params, {})
    assert.equal(evidence.has(expiredCompleted.id), false)
    assert.equal(jobs.get(legacy.id)?.result, null)
    assert.deepEqual(jobs.get(legacy.id)?.params, {})
    assert.deepEqual(jobs.get(terminalFuture.id)?.result, { ok: true })
    assert.equal(evidence.has(terminalFuture.id), false)
    assert.equal(evidence.has(liveRenewed.id), true)
    assert.equal(jobs.get(liveRenewed.id)?.status, 'queued')
    assert.equal(evidence.has(liveFuture.id), true)
    assert.equal(abandon.mock.calls.length, 1)
    const abandonArgs = abandon.mock.calls[0]?.[0] as Row | undefined
    assert.deepEqual(abandonArgs?.where?.attemptId?.in, [expiredQueued.id])
  } finally {
    abandon.mockRestore()
  }
})
