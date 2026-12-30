import { afterAll, beforeAll, beforeEach, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { faceGrant, faceQuality, faceVector } from './face-fixture.js'
import express from 'express'
import { DEFAULT_TAXONOMY_V1 } from '../../src/modules/ai/taxonomy/seed.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/ai_admin_test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../../src/config/prisma.js') as typeof import('../../src/config/prisma.js')
const { signAccessToken } = require('../../src/utils/jwt.js') as typeof import('../../src/utils/jwt.js')
const { errorMiddleware } = require('../../src/middleware/error.middleware.js') as typeof import('../../src/middleware/error.middleware.js')
const { aiAdminRouter } = require('../../src/modules/ai/admin.routes.js') as typeof import('../../src/modules/ai/admin.routes.js')
const { sourceVersion } = require('../../src/modules/media/version.js') as typeof import('../../src/modules/media/version.js')
const { resultSourceVersion } = require('../../src/modules/ai/result-source.js') as typeof import('../../src/modules/ai/result-source.js')
const { loadProfileCatalog, profileId } = require('../../src/modules/ai/profile-catalog.js') as typeof import('../../src/modules/ai/profile-catalog.js')

const owner = randomUUID()
const other = randomUUID()
const member = randomUUID()
const adminToken = signAccessToken({ sub: owner, sid: 'owner-session' })
const memberToken = signAccessToken({ sub: member, sid: 'member-session' })
const grant = { task: 'image.classification', modelId: 'local/Vision', modelRevision: 'v1' }
const embedding = { task: 'image.embedding', modelId: 'xenova/clip-vit-base-patch32', modelRevision: 'quantized-6b7c52' }
const alternateEmbedding = { task: 'image.embedding', modelId: 'google/siglip2-base-patch16-224', modelRevision: 'cpu-v1' }
const workerInput = { name: 'vision', grants: [grant], maxConcurrency: 2 }
const openClassification = { grant: { task: 'image.classification' } }

type Row = Record<string, any>
const workers = new Map<string, Row>()
const files = new Map<string, Row>()
const jobs = new Map<string, Row>()
const results = new Map<string, Row>()
const scopes = new Map<string, Row>()
const jobLocks = new Map<string, Promise<void>>()
let compressions: Row[] = []
let beforeJobUpdate: ((where: Row) => void) | undefined

function addWorker(over: Row = {}): Row {
  const row = {
    ...workerInput, id: randomUUID(), userId: owner, status: 'active', createdAt: new Date(), lastSeenAt: null, managedKey: null,
    enrollmentExpiresAt: null, credentialHash: 'credential-hash', sessionHash: 'session-hash', sessionExpiresAt: new Date(),
    ...over,
  }
  workers.set(row.id, row)
  return row
}

function addFile(over: Row = {}): Row {
  const row = { id: randomUUID(), userId: owner, status: 'active', mimeType: 'image/webp', provider: 's3',
    connectedAccountId: 'account', providerFileId: randomUUID(), checksum: null, sizeBytes: 1n, compressedVersion: null,
    createdAt: new Date(Date.now() - 1000), deletedAt: null, ...over }
  files.set(row.id, row)
  return row
}

function addJob({ result, frameDigests, ...over }: Row = {}): Row {
  const tuple = over.task === 'face.analysis' ? faceGrant : over.task === 'image.embedding' ? embedding : undefined
  const row = {
    id: randomUUID(), userId: owner, fileId: over.fileId ?? addFile().id, workerId: null,
    ...(tuple ?? { task: 'image.classification', modelId: '', modelRevision: '' }),
    profileId: tuple ? profileId(tuple) : null,
    executionModelId: null, executionModelRevision: null, taxonomyVersion: 1,
    sourceVersion: null, baseResultId: null, baseRevision: null,
    status: 'queued', attempt: 0, errorCode: null, updatedAt: new Date(), createdAt: new Date(), compressionDeadline: null, ...over,
    automatic: over.automatic ?? false, automaticRevoked: over.automaticRevoked ?? false,
  }
  jobs.set(row.id, row)
  if (row.profileId) scopes.set(`${row.userId}:${row.profileId}`, { disposition: 'available', scopeEpoch: 0 })
  if (result) {
    results.set(row.id, {
      id: randomUUID(), jobId: row.id, userId: row.userId, fileId: row.fileId, task: row.task, profileId: row.profileId,
      modelId: row.executionModelId ?? (row.modelId || grant.modelId), modelRevision: row.executionModelRevision ?? (row.modelRevision || grant.modelRevision),
      taxonomyVersion: row.taxonomyVersion, completedAt: new Date(), result, frameDigests, videoFaceConsent: over.videoFaceConsent ?? false,
      sourceVersion: resultSourceVersion(files.get(row.fileId) as any),
    })
  }
  return row
}

function select(row: Row, fields: Row) {
  return Object.fromEntries(Object.keys(fields).map((key) => [key, key === 'file' ? files.get(row.fileId) : row[key]]))
}

function scopeRow(userId: string, profile: string) {
  return scopes.get(`${userId}:${profile}`)
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'processingGrants' || key === 'compressionGrants') return row[key] == null
    if (key === 'profile' && value?.isNot?.retiredAt) return row.retiredAt == null
    if (key === 'OR') return value.some((clause: Row) => matches(row, clause))
    if (key === 'published' && value?.is === null) return !results.has(row.id)
    if (value?.in) return value.in.includes(row[key])
    if (value?.startsWith && typeof value === 'object') return row[key].startsWith(value.startsWith)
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
Reflect.set(prisma.registeredWorker, 'findMany', async ({ where, select: fields }: Row) => find(workers, where).map((row) => select(row, fields)))
Reflect.set(prisma.registeredWorker, 'findFirst', async ({ where, select: fields }: Row) => {
  const [row] = find(workers, where)
  return row ? select(row, fields) : null
})
Reflect.set(prisma.registeredWorker, 'create', async ({ data, select: fields }: Row) => select(addWorker({
  credentialHash: null, sessionHash: null, sessionExpiresAt: null, ...data,
}), fields))
Reflect.set(prisma.aiJob, 'findFirst', async ({ where, select: fields, include }: Row) => {
  const [row] = find(jobs, where)
  return row ? fields ? select(row, fields) : { ...row, ...(include?.published && { published: results.get(row.id) ?? null }) } : null
})
// Taxonomy catalogue reads go through the global client (not the enqueue tx);
// serve seed v1 like MySQL would on a deployed instance.
Reflect.set(prisma.aiLabelTaxonomy, 'findFirst', async () => ({ version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 }))
Reflect.set(prisma.aiLabelTaxonomy, 'findUnique', async ({ where }: Row) => where.version === DEFAULT_TAXONOMY_V1.version
  ? { version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 } : null)
Reflect.set(prisma.aiLabelTaxonomy, 'createMany', async () => ({ count: 0 }))

const filePeople = new Map<string, Row[]>()

// In-memory stand-in for predicate/response tests. Track locking reads within a
// transaction, and make conditional writes atomic, without an external database.
Reflect.set(prisma, '$transaction', async (run: (tx: Row) => Promise<unknown>, options: Row) => {
  const workerLocks = new Set<string>()
  const fileLocks = new Set<string>()
  const unlock: (() => void)[] = []
  return run({
    $queryRaw: async (query: TemplateStringsArray | { sql: string; values: any[] }, ...params: string[]) => {
      const sql = ('sql' in query ? query.sql : query.join('?')).replace(/\s+/g, ' ').trim()
      if (sql.includes('UTC_TIMESTAMP(3) AS ts')) return [{ ts: new Date() }]
      const values = 'sql' in query ? query.values : params
      if (sql.includes('SELECT a.result_id AS resultId')) {
        assert.equal(options.isolationLevel, 'RepeatableRead')
        assert.match(sql, /JOIN ai_people_states ps ON ps.user_id=a.user_id AND ps.enabled=TRUE/)
        assert.match(sql, /JOIN ai_vector_policies vp ON vp.user_id=a.user_id AND vp.face=TRUE/)
        assert.match(sql, /c.user_id=a.user_id AND c.profile_id=a.profile_id AND c.id=a.cluster_id/)
        assert.match(sql, /i.user_id=c.user_id AND i.id=c.identity_id/)
        assert.match(sql, /r.completed_at=s.version.*r.source_version = SHA2/)
        assert.match(sql, /a.file_id=\? AND a.result_id IN .* AND s.available=TRUE AND COALESCE\(i.hidden,FALSE\)=FALSE/)
        assert.match(sql, /CASE WHEN a\.sample_index>=0 THEN CAST\(a\.sample_index AS CHAR\)/)
        assert.match(sql, /JSON_TYPE\(JSON_EXTRACT\(r\.result, CONCAT\('\$\.faces\[', a\.slot, '\]\.frameIndex'\)\)\) = 'INTEGER'/)
        assert.match(sql, /END AS representativeFrameIndex/)
        const [userId] = values
        const [fileId, resultId] = values.slice(-2)
        return (filePeople.get(resultId) ?? []).filter(row => row.userId === userId && row.fileId === fileId && row.visible)
          .map(row => ({ ...row, resultId }))
      }
      if (sql.includes('FROM ai_results r')) {
        assert.equal(options.isolationLevel, 'RepeatableRead')
        assert.match(sql, /r.source_version = SHA2/)
        assert.doesNotMatch(sql, /j\.status/)
        const [userId, ...jobIds] = values
        return [...results.values()].filter(result => {
          const file = files.get(result.fileId)
          return result.userId === userId && jobIds.includes(result.jobId) && file?.userId === userId && file?.status === 'active' &&
            file?.deletedAt === null && result.sourceVersion === resultSourceVersion(file as any)
        })
      }
      assert.equal(options.isolationLevel, 'ReadCommitted')
      if (sql.includes('FROM users')) return [{ id: values[0] }]
      if (sql.includes('FROM ai_people_states')) return []
      if (sql.includes('FROM ai_owner_profiles')) return [scopeRow(values[0], values[1])].filter(Boolean)
      if (sql.includes('FROM ai_jobs')) {
        const [id] = values
        const previous = jobLocks.get(id)
        let release: () => void = () => undefined
        const lock = new Promise<void>(resolve => { release = resolve })
        jobLocks.set(id, lock)
        unlock.push(() => {
          if (jobLocks.get(id) === lock) jobLocks.delete(id)
          release()
        })
        await previous
        beforeJobUpdate?.({ id })
        return giveJob(id)
      }
      if (sql.includes('FROM workers')) {
        assert.equal(sql, 'SELECT id FROM workers WHERE id = ? AND user_id = ? FOR UPDATE')
        const [id, userId] = values
        const rows = find(workers, { id, userId })
        for (const row of rows) workerLocks.add(row.id)
        return rows
      }
      if (sql === 'SELECT id FROM files WHERE id = ? AND user_id = ? FOR SHARE') {
        fileLocks.add(values[0])
        return [{ id: values[0] }]
      }
      assert.match(sql, /FROM files WHERE user_id = \? AND status = 'active' AND deleted_at IS NULL AND provider = 's3' AND pending_sha256 IS NULL AND \(mime_type LIKE 'image\/%' OR mime_type LIKE 'video\/%'\)/)
      assert.match(sql, /ORDER BY id ASC LIMIT \? FOR SHARE$/)
      const [userId, ...rest] = values
      const limit = Number(rest.pop())
      let eligible = find(files, { userId, status: 'active', deletedAt: null }).filter((file) => /^(image|video)\//.test(file.mimeType))
      if (sql.includes('created_at <')) {
        const cutoff = rest.shift()
        eligible = eligible.filter(file => file.createdAt < cutoff)
      }
      if (sql.includes('id >')) eligible = eligible.filter((file) => file.id > rest[0])
      if (sql.includes('AND id IN') || sql.includes('AND id =')) eligible = eligible.filter((file) => rest.includes(file.id))
      const rows = eligible.sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit)
      for (const row of rows) fileLocks.add(row.id)
      return rows
    },
    registeredWorker: {
      findFirst: prisma.registeredWorker.findFirst,
      update: async ({ where, data, select: fields }: Row) => {
        const [row] = find(workers, where)
        assert.ok(row && workerLocks.has(row.id))
        return select(Object.assign(row, data), fields)
      },
    },
    file: {
      findFirst: async ({ where, select: fields }: Row) => {
        assert.equal(options.isolationLevel, 'RepeatableRead')
        const [row] = find(files, where)
        return row ? select(row, fields) : null
      },
      findMany: async ({ where, select: fields }: Row) => find(files, where).map(row => select(row, fields)),
    },
    compressionJob: { findMany: async ({ where, select: fields }: Row) =>
      compressions.filter(row => matches(row, where)).map(row => select(row, fields)) },
    aiOwnerProfile: { createMany: async ({ data }: Row) => {
      for (const { userId, profileId } of data) {
        if (!scopeRow(userId, profileId)) scopes.set(`${userId}:${profileId}`, { disposition: 'available', scopeEpoch: 0 })
      }
    } },
    aiPeopleFace: { findFirst: async () => null },
    aiVectorEntry: { updateMany: async () => ({ count: 0 }) },
    aiResult: {
      findMany: async ({ where, select: fields }: Row) => {
        assert.equal(options.isolationLevel, 'RepeatableRead')
        assert.equal(where.userId, owner)
        if (!where.fileId) assert.equal(where.task, 'image.classification')
        return find(results, where).map(row => select(row, fields))
      },
      deleteMany: async ({ where }: Row) => {
        const rows = find(results, where)
        for (const row of rows) results.delete(row.jobId)
        return { count: rows.length }
      },
    },
    aiLabelTaxonomy: {
      findFirst: async () => ({ version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 }),
      findUnique: async ({ where }: Row) => where.version === DEFAULT_TAXONOMY_V1.version
        ? { version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 } : null,
      createMany: async () => ({ count: 0 }),
    },
    aiJob: {
      findFirst: prisma.aiJob.findFirst,
      findMany: async ({ where, take, orderBy, select: fields }: Row) => {
        if (options.isolationLevel === 'ReadCommitted') {
          assert.deepEqual(fields, { fileId: true })
          return find(jobs, where).map(row => select(row, fields))
        }
        assert.equal(options.isolationLevel, 'RepeatableRead')
        assert.ok(!fields.result && !fields.published)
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
        assert.ok(workerLocks.size <= 1, 'task-only enqueue holds no worker lock')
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
        assert.equal(options.isolationLevel, 'ReadCommitted')
        const rows = find(jobs, where)
        if (where.workerId) assert.ok(where.status === 'leased' && workerLocks.has(where.workerId))
        else if (!where.fileId) assert.ok(where.file.userId && where.updatedAt instanceof Date)
        for (const row of rows) {
          if ((data.status === 'queued' && !where.workerId) || where.fileId) assert.ok(fileLocks.has(row.fileId))
          Object.assign(row, data, { updatedAt: new Date(row.updatedAt.getTime() + 1) })
        }
        return { count: rows.length }
      },
      update: async ({ where, data }: Row) => {
        const row = jobs.get(where.id)
        assert.ok(row && jobLocks.has(row.id) && fileLocks.has(row.fileId))
        return Object.assign(row, data, { updatedAt: new Date(row.updatedAt.getTime() + 1) })
      },
    },
  }).finally(() => { for (const release of unlock) release() })
})

function giveJob(id: string) {
  return jobs.has(id) ? [{ id }] : []
}

let base: string
let server: ReturnType<ReturnType<typeof express>['listen']>
beforeAll(async () => {
  await loadProfileCatalog()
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
beforeEach(() => { workers.clear(); files.clear(); jobs.clear(); results.clear(); scopes.clear(); compressions = []; beforeJobUpdate = undefined })
afterAll(() => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())))

async function call(method: string, path: string, data?: unknown, token: string | null = adminToken) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  return { status: response.status, body: response.status === 204 ? null : await response.json() as any, cache: response.headers.get('cache-control') }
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
  assert.deepEqual(Object.keys(worker).sort(), ['createdAt', 'enrollmentExpiresAt', 'grants', 'id', 'lastSeenAt', 'maxConcurrency', 'name', 'online', 'status'])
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

test('compression-only workers are absent from AI administration and cannot be targeted', async () => {
  const compressionWorker = addWorker({ grants: [], compressionGrants: ['image.compress'] })
  const listed = await call('GET', '/workers')
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.workers, [])
  assert.equal((await call('PATCH', `/workers/${compressionWorker.id}`, { status: 'paused' })).status, 404)
  const image = addFile()
  assert.equal((await call('POST', '/jobs', { workerId: compressionWorker.id, grant: embedding, fileIds: [image.id] })).status, 404)
})

test('job and file task views report the live owner/version-scoped compression delay', async () => {
  const image = addFile()
  const deadline = new Date(Date.now() + 180_000)
  const pending = addJob({ fileId: image.id, compressionDeadline: deadline })
  compressions.push({ fileId: image.id, userId: owner, sourceVersion: sourceVersion(image as any), status: 'review', createdAt: new Date() })
  const detail = await call('GET', `/jobs/${pending.id}`)
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.job.delay, { reason: 'review', deadline: deadline.toISOString() })
  const tasks = await call('GET', `/files/${image.id}/tasks`)
  assert.equal(tasks.body.tasks.find((row: Row) => row.task === pending.task).jobs[0].delay.reason, 'review')
  compressions[0].sourceVersion = 'wrong version'
  assert.equal((await call('GET', `/jobs/${pending.id}`)).body.job.delay, null)
})

test('video jobs require face grants and fresh consent for enqueue, backfill, retry and reprocess', async () => {
  const original = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  onTestFinished(() => {
    if (original === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = original
  })
  delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
  const video = addFile({ mimeType: 'video/mp4' })
  const face = faceGrant
  const worker = addWorker({ grants: [face, grant] })
  const target = { workerId: worker.id, grant: face, faceConsent: true }
  const consent = { faceConsent: true, videoFaceConsent: true }
  const input = { ...target, fileIds: [video.id] }
  assert.equal((await call('POST', '/jobs', { ...input, ...consent })).status, 400)
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  assert.equal((await call('POST', '/jobs', { ...openClassification, fileIds: [video.id] })).status, 400)
  assert.equal((await call('POST', '/jobs', input)).status, 400)
  assert.equal((await call('POST', '/backfill', target)).body.skipped, 1)
  assert.equal((await call('POST', '/backfill', { ...target, ...consent })).body.queued, 1)
  const [job] = jobs.values()
  assert.equal(job.videoFaceConsent, true)
  assert.equal((await call('GET', '/jobs')).body.jobs[0].isVideo, true)
  for (const operation of ['retry', 'reprocess']) {
    job.status = 'failed'
    const path = `/jobs/${job.id}/${operation}`
    const body = operation === 'retry' ? { faceConsent: true } : { faceConsent: true, consent: true }
    assert.equal((await call('POST', path, body)).status, 400)
    assert.equal((await call('POST', path, { ...body, ...consent })).status, 200)
  }
})

test('open enqueue scopes active images and deduplicates concurrent batches without a worker', async () => {
  const valid = addFile()
  const fileIds = [valid.id, valid.id, addFile({ userId: other }).id, addFile({ status: 'deleted' }).id,
    addFile({ mimeType: 'imagefake/png' }).id, addFile({ mimeType: 'video/mp4' }).id, randomUUID()]
  const send = (ids = fileIds) => call('POST', '/jobs', { ...openClassification, fileIds: ids })
  assert.equal((await send([])).status, 400)
  assert.equal((await send(Array(101).fill(valid.id))).status, 400)
  const responses = await Promise.all([send(), send()])
  assert.ok(responses.every(result => result.status === 202))
  assert.deepEqual(responses.map(result => result.body.queued).sort(), [0, 1])
  assert.equal(jobs.size, 1)
  const [saved] = jobs.values()
  assert.deepEqual([saved.modelId, saved.modelRevision], ['', ''])
  assert.equal(saved.fileId, valid.id)
  assert.equal(saved.userId, owner)
  assert.equal(saved.workerId, null)
})

test('jobs and backfill reject crossed open and pinned target shapes', async () => {
  const file = addFile()
  const { id: workerId } = addWorker({ grants: [grant, embedding] })
  for (const target of [
    { grant, workerId }, { grant }, { ...openClassification, workerId },
    { grant: embedding }, { grant: { task: embedding.task } }, { grant: { task: embedding.task }, workerId },
  ]) {
    for (const path of ['/jobs', '/backfill']) {
      const input = path === '/jobs' ? { ...target, fileIds: [file.id] } : target
      const response = await call('POST', path, input)
      assert.equal(response.status, 400)
      assert.equal(response.body.code, 'VALIDATION_ERROR')
    }
  }
  assert.equal(jobs.size, 0)
})

test('backfill is missing-only and binds its snapshot cursor to an exact catalog target', async () => {
  const worker = addWorker({ grants: [embedding, alternateEmbedding] })
  const target = { grant: embedding, workerId: worker.id }
  const imageIds = Array.from({ length: 101 }, (_, i) => `12345678-abcd-4000-8000-${String(i).padStart(12, '0')}`)
  for (const id of imageIds.slice().reverse()) addFile({ id })
  addFile({ userId: other })
  const foreign = addWorker({ userId: other, grants: [embedding] })
  assert.equal((await call('POST', '/jobs', { ...target, workerId: foreign.id, fileIds: [imageIds[0]] })).status, 404)
  assert.equal((await call('POST', '/backfill', { ...target, workerId: foreign.id })).status, 404)
  const completed = addJob({ fileId: imageIds[0], ...embedding, status: 'failed', result: { vector: faceVector(1) } })
  const resultId = results.get(completed.id)!.id
  const first = await call('POST', '/backfill', target)
  assert.equal(first.status, 202)
  assert.equal(first.body.queued, 99)
  assert.equal(first.body.skipped, 1)
  const cursor = first.body.nextCursor
  assert.equal(typeof cursor, 'string')
  assert.equal((await call('POST', '/backfill', { ...target, cursor: imageIds[99] })).status, 400)
  assert.equal((await call('POST', '/backfill', { ...target, grant: alternateEmbedding, cursor })).body.code, 'AI_BACKFILL_CURSOR_INVALID')
  const peer = addWorker({ grants: [embedding] })
  assert.equal((await call('POST', '/backfill', { ...target, workerId: peer.id, cursor })).body.code, 'AI_BACKFILL_CURSOR_INVALID')
  addFile({ id: '12345678-abcd-4000-8000-999999999999', createdAt: new Date(Date.now() + 10_000) })
  files.delete(imageIds[99])
  const second = await call('POST', '/backfill', { ...target, cursor })
  assert.deepEqual(second.body, { queued: 1, nextCursor: null })
  assert.deepEqual((await call('POST', '/backfill', { ...target, cursor })).body, { queued: 0, skipped: 1, nextCursor: null })
  assert.equal(results.get(completed.id)!.id, resultId)
  const addProfile = await call('POST', '/jobs', { ...target, grant: alternateEmbedding, fileIds: [imageIds[0]] })
  assert.equal(addProfile.body.queued, 1)
  assert.deepEqual([...jobs.values()].filter(job => job.fileId === imageIds[0]).map(job => job.profileId),
    [profileId(embedding), profileId(alternateEmbedding)])
  assert.equal((await call('POST', '/jobs', { workerId: peer.id, grant: alternateEmbedding, fileIds: [imageIds[0]] })).status, 400)
  assert.equal((await call('POST', '/jobs', { ...target, grant: { ...embedding, modelRevision: 'unknown' }, fileIds: [imageIds[0]] })).body.code,
    'AI_PROFILE_NOT_ALLOWED')
})

test('retired profiles cannot be listed, counted, inspected or retried', async () => {
  const retired = addJob({ ...faceGrant, profileId: profileId(faceGrant), retiredAt: new Date(), status: 'failed' })
  const listed = await call('GET', '/jobs')
  assert.equal(listed.body.counts.failed, 0)
  assert.equal(listed.body.jobs.length, 0)
  assert.equal((await call('GET', `/jobs/${retired.id}`)).status, 404)
  assert.equal((await call('POST', `/jobs/${retired.id}/retry`, { faceConsent: true })).status, 404)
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
  assert.deepEqual(filtered.body.counts, { queued: 52, leased: 0, completed: 0, failed: 1, cancelled: 0, deleted: 0 }, 'agnostic worker filter is task-scoped, so the otherProfile row now counts')
  assert.equal(filtered.body.jobs.length, 50)
  // `failed` and `otherProfile` share the newest timestamp; order is by
  // updatedAt desc then id desc, so either may head the page. Both are in
  // the task-scoped result set (the point of the agnostic filter).
  assert.ok([failed.id, otherProfile.id].includes(filtered.body.jobs[0].id))
  assert.ok(filtered.body.jobs.some((job: Row) => job.id === failed.id))
  assert.ok(filtered.body.jobs.some((job: Row) => job.id === otherProfile.id), 'task-scoped agnostic filter includes the former other-profile row')
  assert.equal((await call('GET', '/jobs')).body.counts.queued, 52)
  assert.equal((await call('GET', `/jobs?workerId=${foreignWorker.id}`)).status, 404)
  assert.equal((await call('GET', `/jobs?workerId=${worker.id}&workerId=${foreignWorker.id}`)).status, 400)
  for (const job of [mismatched, foreign]) {
    assert.equal((await call('GET', `/jobs/${job.id}`)).status, 404)
    assert.equal((await call('POST', `/jobs/${job.id}/retry`)).status, 404)
  }
  const detail = await call('GET', `/jobs/${failed.id}`)
  assert.deepEqual(Object.keys(detail.body.job).sort(), ['attempt', 'delay', 'errorCode', 'fileId', 'id', 'isVideo', 'modelId', 'modelRevision', 'profileId', 'published', 'result', 'resultId', 'status', 'task', 'taxonomyVersion', 'updatedAt'])
  const retried = await Promise.all([call('POST', `/jobs/${failed.id}/retry`), call('POST', `/jobs/${failed.id}/retry`)])
  assert.deepEqual(retried.map((response) => response.status).sort(), [200, 409])
  assert.deepEqual(retried.find((response) => response.status === 200)!.body, { queued: 1 })
  assert.equal(failed.status, 'queued')
  assert.equal(failed.attempt, 0)
  assert.equal(failed.leaseHash, null)
  assert.equal(failed.errorCode, null)
})

test('face jobs require explicit grant and consent, including manual retry and backfill', async () => {
  const grants = [faceGrant]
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
  const unsupported = addJob({ ...faceGrant, modelRevision: 'unsupported', status: 'failed' })
  const rejected = await call('POST', `/jobs/${unsupported.id}/retry`, { faceConsent: true })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.code, 'AI_GRANT_NOT_ALLOWED')
  assert.equal(unsupported.status, 'failed')
})

test('pause and revoke invalidate sessions and held leases without touching completion results', async () => {
  const worker = addWorker({ grants: [grant, embedding] })
  const peer = addWorker()
  const lease = { status: 'leased', leaseHash: 'lease-hash', leaseExpiresAt: new Date() }
  const first = addJob({ ...lease, workerId: worker.id, attempt: 1 })
  const exhausted = addJob({ ...lease, workerId: worker.id, attempt: 3 })
  const otherLease = addJob({ ...lease, workerId: peer.id, attempt: 1 })
  const revokedAutomatic = addJob({ ...lease, workerId: worker.id, attempt: 1, automatic: true, automaticRevoked: true })
  const result = { taxonomyVersion: 1, labels: [{ label: 'person', score: 0.5 }] }
  const complete = addJob({ ...lease, workerId: worker.id, status: 'completed', result })
  const patch = (status: string) => call('PATCH', `/workers/${worker.id}`, { status })
  assert.equal((await patch('paused')).body.worker.status, 'paused')
  assert.equal(worker.sessionHash, null)
  assert.equal(worker.sessionExpiresAt, null)
  assert.equal(worker.credentialHash, 'credential-hash')
  assert.equal(first.status, 'queued')
  assert.equal(first.attempt, 1)
  assert.equal(exhausted.status, 'failed')
  assert.equal(revokedAutomatic.status, 'cancelled')
  for (const job of [first, exhausted, revokedAutomatic]) {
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
  assert.equal((await call('POST', '/jobs', { grant: embedding, workerId: worker.id, fileIds: [first.fileId] })).status, 409)
})

test('per-image status includes six tasks and recent profiles without exposing any result or unrelated job', async () => {
  const file = addFile()
  const baseJob = { fileId: file.id }
  const older = addJob({ ...baseJob, ...embedding, status: 'failed', result: { vector: faceVector(1) }, updatedAt: new Date(1) })
  const latest = addJob({ ...baseJob, ...alternateEmbedding, profileId: profileId(alternateEmbedding), status: 'queued', updatedAt: new Date(2) })
  const face = addJob({ ...baseJob, task: 'face.analysis', status: 'completed', result: { faces: ['hidden'] }, leaseHash: 'hidden' })
  addJob({ ...baseJob, userId: other, task: 'image.ocr', status: 'completed' })
  addJob({ ...baseJob, task: 'unsupported', status: 'completed' })
  addJob({ task: 'image.caption', status: 'leased' })

  const path = `/files/${file.id}/tasks`
  const response = await call('GET', path)
  assert.equal(response.status, 200)
  assert.equal(response.cache, 'private, no-store')
  assert.deepEqual(response.body.tasks.map(({ task }: Row) => task).sort(), [
    'face.analysis', 'image.caption', 'image.classification', 'image.embedding', 'image.object_detection', 'image.ocr',
  ])
  const states = Object.fromEntries(response.body.tasks.map((row: Row) => [row.task, row]))
  assert.ok(!('status' in states['image.embedding']))
  assert.deepEqual(states['image.embedding'].jobs.map(({ id, status, resultId }: Row) => [id, status, resultId]),
    [[latest.id, 'queued', null], [older.id, 'failed', results.get(older.id)!.id]])
  assert.equal(states['face.analysis'].jobs[0].id, face.id)
  for (const task of ['image.caption', 'image.classification', 'image.object_detection', 'image.ocr']) {
    assert.deepEqual(states[task], { task, jobs: [] })
  }
  for (const row of response.body.tasks.flatMap(({ jobs }: Row) => jobs)) {
    assert.deepEqual(Object.keys(row).sort(), ['attempt', 'delay', 'errorCode', 'fileId', 'id', 'isVideo', 'modelId', 'modelRevision', 'profileId', 'published', 'resultId', 'status', 'task', 'taxonomyVersion', 'updatedAt'])
  }
  const empty = await call('GET', `/files/${addFile().id}/tasks`)
  assert.equal(empty.status, 200)
  assert.ok(empty.body.tasks.every((row: Row) => !row.jobs.length))
  for (const file of [addFile({ userId: other }), addFile({ status: 'deleted' }), addFile({ mimeType: 'video/mp4' }), { id: randomUUID() }]) {
    assert.equal((await call('GET', `/files/${file.id}/tasks`)).status, 404)
  }
  assert.equal((await call('GET', '/files/invalid/tasks')).status, 400)
  assert.equal((await call('GET', path, undefined, memberToken)).status, 403)
})

test('cancel and delete result retain deduplication tombstones and do not touch the original', async () => {
  const worker = addWorker()
  const queued = addJob({ automatic: true })
  const leased = addJob({ status: 'leased' })
  const original = addFile()
  const completed = addJob({ fileId: original.id, status: 'completed', result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 1 }] },
    workerId: worker.id, leaseHash: 'old-worker-replay', completedAt: new Date(), attempt: 2 })
  assert.equal((await call('POST', `/jobs/${leased.id}/cancel`)).status, 409)
  assert.equal((await call('DELETE', `/jobs/${queued.id}/result`)).status, 409)
  assert.deepEqual((await call('POST', `/jobs/${queued.id}/cancel`)).body, { status: 'cancelled' })
  const deletion = await Promise.all([0, 1].map(() => call('DELETE', `/jobs/${completed.id}/result`)))
  assert.deepEqual(deletion.map(({ status }) => status).sort(), [200, 409])
  assert.deepEqual(deletion.find(({ status }) => status === 200)?.body, { status: 'deleted' })
  assert.equal(completed.completedAt, null)
  assert.equal(completed.workerId, null)
  assert.equal(completed.leaseHash, null)
  assert.equal(results.has(completed.id), false)
  assert.equal(files.get(original.id), original)
  assert.equal(original.status, 'active')
  assert.equal((await call('POST', '/jobs', { ...openClassification, fileIds: [queued.fileId, completed.fileId] })).body.queued, 0, 'tombstones keep the "" queue key reserved')
  assert.deepEqual((await call('POST', '/backfill', openClassification)).body, { queued: 0, skipped: 3, nextCursor: null })
  assert.equal(queued.status, 'cancelled')
  assert.equal(queued.automatic, true)
  assert.equal(completed.status, 'deleted')
  assert.equal((await call('GET', `/jobs/${completed.id}`)).body.job.result, null)
  assert.deepEqual((await call('GET', '/jobs')).body.counts, { queued: 0, leased: 1, completed: 0, failed: 0, cancelled: 1, deleted: 1 })
})

test('reprocess requires per-action consent, resets terminal jobs as manual, and protects owner scope', async () => {
  const face = addJob({ status: 'completed', task: 'face.analysis', attempt: 3, automatic: true, automaticRevoked: true,
    result: { faces: ['hidden'] }, completedAt: new Date(), leaseHash: 'old', workerId: randomUUID() })
  const path = `/jobs/${face.id}/reprocess`
  for (const body of [undefined, {}, { consent: false, faceConsent: true }, { faceConsent: true }, { consent: true }]) {
    assert.equal((await call('POST', path, body)).status, 400)
  }
  assert.equal(face.status, 'completed')
  const resultId = results.get(face.id)!.id
  const replacement = { consent: true, faceConsent: true, expectedResultId: resultId, confirmReplace: true }
  assert.equal((await call('POST', path, { ...replacement, expectedResultId: randomUUID() })).body.code, 'AI_REPLACEMENT_STALE')
  const responses = await Promise.all([0, 1].map(() => call('POST', path, replacement)))
  assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 409])
  assert.deepEqual(responses.find(({ status }) => status === 200)?.body, { queued: 1 })
  assert.deepEqual(select(face, { status: true, attempt: true, baseResultId: true, completedAt: true, leaseHash: true,
    workerId: true, automatic: true, automaticRevoked: true }), {
    status: 'queued', attempt: 0, baseResultId: resultId, completedAt: null, leaseHash: null,
    workerId: null, automatic: false, automaticRevoked: false,
  })
  assert.equal((await call('GET', `/jobs/${face.id}`)).body.job.resultId, resultId)
  for (const status of ['cancelled', 'deleted', 'failed']) {
    const job = addJob({ status })
    assert.equal((await call('POST', `/jobs/${job.id}/reprocess`, { consent: true })).status, 200)
    assert.equal(job.status, 'queued')
  }
  const leased = addJob({ status: 'leased' })
  assert.equal((await call('POST', `/jobs/${leased.id}/reprocess`, { consent: true })).status, 409)
  const inactive = addJob({ status: 'completed', fileId: addFile({ status: 'deleted' }).id })
  assert.equal((await call('POST', `/jobs/${inactive.id}/reprocess`, { consent: true })).status, 404)
  for (const job of [addJob({ userId: other }), addJob({ fileId: addFile({ userId: other }).id })]) {
    assert.equal((await call('POST', `/jobs/${job.id}/cancel`)).status, 404)
    assert.equal((await call('POST', `/jobs/${job.id}/reprocess`, { consent: true })).status, 404)
    assert.equal((await call('DELETE', `/jobs/${job.id}/result`)).status, 404)
  }
})

test('explicit enqueue adopts queued automatic jobs, while backfill does not touch existing jobs', async () => {
  const automatic = { automatic: true, automaticRevoked: true }
  const first = addJob(automatic)
  const second = addJob(automatic)
  const failed = addJob({ ...automatic, status: 'failed' })
  const cancelled = addJob({ ...automatic, status: 'cancelled' })
  const deleted = addJob({ ...automatic, status: 'deleted' })
  assert.equal((await call('POST', '/jobs', { ...openClassification, fileIds: [first.fileId] })).body.queued, 0)
  assert.equal(first.automatic, false)
  assert.equal(first.automaticRevoked, false)
  assert.equal(second.automatic, true)
  assert.deepEqual((await call('POST', '/backfill', openClassification)).body, { queued: 0, skipped: 5, nextCursor: null })
  assert.equal(second.automatic, true)
  assert.equal(second.automaticRevoked, true)
  for (const untouched of [failed, cancelled, deleted]) assert.equal(untouched.automatic, true)
  assert.equal((await call('POST', `/jobs/${failed.id}/retry`)).status, 200)
  assert.equal(failed.automatic, false)
  assert.equal(failed.automaticRevoked, false)
})

test('task-only manual/backfill without workerId queues ""; execution display and retry clearing', async () => {
  const file = addFile()
  assert.deepEqual((await call('POST', '/jobs', { grant: { task: 'image.ocr' }, fileIds: [file.id] })).body, { queued: 1 })
  const queued = [...jobs.values()].find(job => job.task === 'image.ocr')!
  assert.deepEqual([queued.modelId, queued.modelRevision], ['', ''])
  assert.deepEqual((await call('POST', '/backfill', { grant: { task: 'image.ocr' } })).body, { queued: 0, skipped: 1, nextCursor: null })
  // Admin display reflects the executed model; queued agnostic rows show ''.
  const done = addJob({ task: 'image.ocr', modelId: '', modelRevision: '', status: 'completed', result: { text: 'x' },
    executionModelId: 'Reader', executionModelRevision: 'R1' })
  const shown = (await call('GET', `/jobs/${done.id}`)).body.job
  assert.deepEqual([shown.modelId, shown.modelRevision], ['Reader', 'R1'])
  assert.ok(!('executionModelId' in shown))
  const retried = addJob({ task: 'image.ocr', modelId: '', modelRevision: '', status: 'failed', attempt: 3,
    executionModelId: 'Reader', executionModelRevision: 'R1' })
  assert.equal((await call('POST', `/jobs/${retried.id}/retry`)).status, 200)
  assert.deepEqual([retried.executionModelId, retried.executionModelRevision, retried.attempt], [null, null, 0], 'retry clears the binding for rebinding')
  assert.deepEqual([(await call('GET', `/jobs/${retried.id}`)).body.job.modelId], [''])
})

test('cancel cannot invalidate a lease acquired after the initial status read', async () => {
  const job = addJob()
  beforeJobUpdate = (where) => {
    assert.equal(where.id, job.id)
    Object.assign(job, { status: 'leased', leaseHash: 'new-lease', workerId: randomUUID() })
  }
  assert.equal((await call('POST', `/jobs/${job.id}/cancel`)).status, 409)
  assert.equal(job.status, 'leased')
  assert.equal(job.leaseHash, 'new-lease')
})

test('managed workers are absent from external listings and cannot be controlled', async () => {
  const local = addWorker({ managedKey: 'local:image.classification' })
  const cloud = addWorker({ managedKey: 'cloud' })
  const external = addWorker({ managedKey: null })
  assert.equal((await call('PATCH', `/workers/${local.id}`, { status: 'revoked' })).status, 404)
  assert.equal((await call('PATCH', `/workers/${cloud.id}`, { status: 'paused' })).status, 404)
  assert.deepEqual((await call('GET', '/workers')).body.workers.map((w: Row) => w.id), [external.id])
  assert.equal(local.status, 'active')
  assert.equal(cloud.status, 'active')
})

test('file results are private read-only summaries without biometric or embedding vectors', async () => {
  const file = addFile()
  const fileId = file.id
  const path = `/files/${fileId}/results`
  const spatial = { frameIndex: 0, box: [0, 0, 1, 1], score: 0.7 }
  const tracked = { ...spatial, observations: [spatial, { ...spatial, frameIndex: 1, score: 0.4 }] }
  const later = { ...spatial, frameIndex: 2, score: 0.9 }
  const outputs = {
    'image.classification': { taxonomyVersion: 1, labels: [{ label: 'animal', score: 0.9, children: [{ label: 'cat', score: 0.81 }] }] },
    'image.caption': { caption: 'A cat' }, 'image.ocr': { text: 'Meet Milo', lines: [{ frameIndex: 0, text: 'Meet Milo', box: [0, 0, 1, 1], score: 0.9 }] },
    'image.object_detection': { objects: [{ ...tracked, label: 'cat' }] },
    'image.embedding': { vector: faceVector(1) },
    'face.analysis': { faces: [{ ...tracked, vector: faceVector(0.6, 0.8), quality: faceQuality }, { ...later, vector: faceVector(0.8, 0.6), quality: faceQuality }] },
  }
  const frameDigests = [0, 150, 330].map(timestampMs => ({ digest: 'a'.repeat(64), timestampMs }))
  const jobIds = new Map<string, string>()
  for (const [task, result] of Object.entries(outputs)) {
    const trackedTask = task === 'face.analysis' || task === 'image.object_detection'
    const status = task === 'face.analysis' ? 'queued' : task === 'image.ocr' ? 'failed' : 'completed'
    const job = addJob({ task, result, fileId, frameDigests: trackedTask ? frameDigests : frameDigests.slice(0, 1), status })
    jobIds.set(task, job.id)
  }
  const alternate = addJob({ ...alternateEmbedding, profileId: profileId(alternateEmbedding), fileId, status: 'completed',
    result: { vector: Array.from({ length: 768 }, (_, i) => i ? 0 : 1) }, frameDigests: frameDigests.slice(0, 1) })
  addJob({ task: 'image.ocr', status: 'completed', result: { text: 'secret' } })
  assert.equal((await call('GET', path, undefined, memberToken)).status, 403)
  assert.equal((await call('GET', `/files/${addFile({ userId: other }).id}/results`)).status, 404)
  const faceResult = results.get(jobIds.get('face.analysis')!)!
  filePeople.set(faceResult.id, [
    { userId: other, fileId, slot: 0, id: 'foreign-face', name: 'Foreign', visible: true },
    { userId: file.userId, fileId, slot: 1, id: 'hidden-face', name: 'Hidden', visible: false },
    { userId: file.userId, fileId, slot: 0, id: 'named-face', personId: 'ada-cluster', frames: [0], name: 'Ada', visible: true, ignored: 0, profileId: faceResult.profileId, revision: 4 },
    { userId: file.userId, fileId, slot: 0, id: 'ignored-face', frames: [1], name: 'Former', visible: true, ignored: 1, profileId: faceResult.profileId, revision: 4 },
  ])
  const response = await call('GET', path)
  assert.equal(response.status, 200)
  assert.ok(!('multiFrame' in response.body))
  assert.doesNotMatch(JSON.stringify(response.body), /foreign-face|hidden-face|Foreign|Hidden/)
  assert.doesNotMatch(JSON.stringify(response.body), /vector|quality|secret/)
  for (const row of response.body.tasks) {
    const job = row.jobs.find((job: Row) => job.id === jobIds.get(row.task))
    const expected: Row = { ...outputs, 'image.embedding': { dimensions: 512 },
      'face.analysis': { detections: [
        { isFace: true, box: { label: 'Face', box: spatial.box, score: spatial.score },
          frames: [{ frameIndex: 0, score: 0.7, box: spatial.box, timestampMs: 0,
            person: { id: 'named-face', personId: 'ada-cluster', name: 'Ada', ignored: false, profileId: faceResult.profileId, revision: 4 } },
          { frameIndex: 1, score: 0.4, box: spatial.box, timestampMs: 150,
            person: { id: 'ignored-face', personId: null, name: null, ignored: true, profileId: faceResult.profileId, revision: 4 } }] },
        { isFace: true, box: { label: 'Face', box: later.box, score: later.score },
          frames: [{ frameIndex: 2, score: 0.9, box: spatial.box, timestampMs: 330 }] },
      ] },
      'image.object_detection': { detections: [{ isFace: false, box: { label: 'cat', box: spatial.box, score: spatial.score },
        frames: [{ frameIndex: 0, score: 0.7, box: spatial.box, timestampMs: 0 }, { frameIndex: 1, score: 0.4, box: spatial.box, timestampMs: 150 }] }] },
      'image.classification': { labels: outputs['image.classification'].labels } }
    assert.equal(job.resultId, results.get(job.id)!.id)
    assert.equal(job.multiFrame, row.task === 'face.analysis' || row.task === 'image.object_detection')
    assert.deepEqual(job.output, expected[row.task])
    if (row.task === 'image.embedding') assert.deepEqual(row.jobs.find((job: Row) => job.id === alternate.id).output, { dimensions: 768 })
  }
  file.checksum = 'updated content'
  const stale = await call('GET', path)
  assert.ok(stale.body.tasks.every(({ jobs }: Row) => jobs.every((job: Row) => job.resultId === null && job.output === null && !job.multiFrame)))
})

test('file face results carry each face representative frame index across frames and omit invalid values', async () => {
  const file = addFile()
  const face = faceGrant
  const frameDigests = [0, 150, 330, 510, 690].map(timestampMs => ({ digest: 'b'.repeat(64), timestampMs }))
  const spatial = { frameIndex: 0, box: [0, 0, 1, 1], score: 0.7 }
  const faces = [
    { ...spatial, observations: [spatial, { ...spatial, frameIndex: 1, score: 0.4 }], vector: faceVector(0.6, 0.8), quality: faceQuality },
    { ...spatial, frameIndex: 2, observations: [{ ...spatial, frameIndex: 2 }, { ...spatial, frameIndex: 3, score: 0.5 }], vector: faceVector(0.8, 0.6), quality: faceQuality },
    { ...spatial, frameIndex: 3, vector: faceVector(1), quality: faceQuality },
    { ...spatial, frameIndex: 4, vector: faceVector(0, 1), quality: faceQuality },
  ]
  const job = addJob({ task: 'face.analysis', result: { faces }, fileId: file.id, frameDigests, status: 'completed' })
  const result = results.get(job.id)!
  const base = { userId: file.userId, fileId: file.id, visible: true, ignored: 0, profileId: result.profileId, revision: 5 }
  filePeople.set(result.id, [
    { ...base, slot: 0, id: 'multi-face', frames: [0, 1], personId: 'cluster-multi', name: 'Multi', representativeFrameIndex: '1' },
    { ...base, slot: 1, id: 'split-face', frames: [2, 3], personId: 'cluster-split', name: 'Split', representativeFrameIndex: 3 },
    { ...base, slot: 2, id: 'bogus-face', frames: [3], personId: 'cluster-bogus', name: 'Bogus', representativeFrameIndex: 'bogus' },
    { ...base, slot: 3, id: 'null-face', frames: [4], personId: 'cluster-null', name: 'Null', representativeFrameIndex: null },
  ])
  const response = await call('GET', `/files/${file.id}/results`)
  assert.equal(response.status, 200)
  const faceRow = response.body.tasks.find((row: Row) => row.task === face.task)
  const [faceJob] = faceRow.jobs.filter((row: Row) => row.id === job.id)
  const detections = faceJob.output.detections
  assert.equal(detections.length, 4)
  const multiPeople = detections[0].frames.map((frame: Row) => frame.person)
  assert.deepEqual(multiPeople.map((person: Row) => person.id), ['multi-face', 'multi-face'])
  for (const person of multiPeople) {
    assert.equal(person.representativeFrameIndex, 1)
    assert.ok(Object.hasOwn(person, 'representativeFrameIndex'))
  }
  const splitFrames = detections[1].frames
  assert.deepEqual(splitFrames.map((frame: Row) => frame.frameIndex), [2, 3])
  const splitPeople = splitFrames.map((frame: Row) => frame.person)
  assert.deepEqual(splitPeople.map((person: Row) => person.id), ['split-face', 'split-face'])
  for (const person of splitPeople) {
    assert.equal(person.representativeFrameIndex, 3)
    assert.ok(Object.hasOwn(person, 'representativeFrameIndex'))
  }
  const bogusPerson = detections[2].frames[0].person
  assert.equal(bogusPerson.id, 'bogus-face')
  assert.ok(!Object.hasOwn(bogusPerson, 'representativeFrameIndex'))
  const nullPerson = detections[3].frames[0].person
  assert.equal(nullPerson.id, 'null-face')
  assert.ok(!Object.hasOwn(nullPerson, 'representativeFrameIndex'))
})
