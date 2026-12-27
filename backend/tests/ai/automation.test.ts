import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import { faceGrant } from './face-fixture.js'
import express from 'express'
import { defaultPolicy, policySchema, type Policy } from '../../src/modules/ai/automation-policy.js'
import { DEFAULT_TAXONOMY_V1 } from '../../src/modules/ai/taxonomy/seed.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../../src/config/prisma.js') as typeof import('../../src/config/prisma.js')
const { automationRouter } = require('../../src/modules/ai/automation.routes.js') as typeof import('../../src/modules/ai/automation.routes.js')
const { readPolicy, replacePolicy, reconcileUploads } = require('../../src/modules/ai/automation-service.js') as typeof import('../../src/modules/ai/automation-service.js')
const { signAccessToken } = require('../../src/utils/jwt.js') as typeof import('../../src/utils/jwt.js')
const { errorMiddleware } = require('../../src/middleware/error.middleware.js') as typeof import('../../src/middleware/error.middleware.js')

const owner = 'owner'
const other = 'other'
type Row = Record<string, any>
type FileRow = { id: string; userId: string; uploadedAt: Date | null; mimeType: string; status: string; handled: boolean }
const policies = new Map<string, Policy>()
const files = new Map<string, FileRow>()
let windows: Row[] = []
let jobs: Row[] = []
let clock = 1000
let failCheckpoint = false
let previewPurges: string[] = []

function addFile(id: string, timestamp: number | null, fields: Partial<FileRow> = {}) {
  files.set(id, {
    id, userId: owner, uploadedAt: timestamp === null ? null : new Date(timestamp),
    mimeType: 'image/jpeg', status: 'active', handled: false, ...fields,
  })
}

function configured({ consent = true, faceConsent = false, revision = 'V1' } = {}): Policy {
  return {
    consent, faceConsent, videoFaceConsent: false, tasks: defaultPolicy().tasks.map(row =>
      row.task === 'face.analysis' ? { ...faceGrant, enabled: true } : row.task === 'image.classification'
        ? { ...row, enabled: true, modelId: 'local/Vision', modelRevision: revision } : row),
  }
}

const policyStore = {
  findUnique: async ({ where }: Row) => policies.get(where.userId) ?? null,
  findUniqueOrThrow: async ({ where }: Row) => policies.get(where.userId),
  createMany: async ({ data: [{ userId, ...policy }] }: Row) => { if (!policies.has(userId)) policies.set(userId, policy as Policy) },
  update: async ({ where, data }: Row) => policies.set(where.userId, data),
}
Reflect.set(prisma.aiAutomationPolicy, 'findUnique', policyStore.findUnique)
Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => ({ status: 'active', role: where.id === 'member' ? 'user' : 'admin' }))

// In-memory stand-in for persistence, with assertions on the locking/predicate
// contracts and simulated rollback if the durable acknowledgment fails.
Reflect.set(prisma, '$transaction', async (run: (tx: Row) => Promise<unknown>, options: Row) => {
  assert.equal(options.isolationLevel, 'ReadCommitted')
  const jobSnapshot = structuredClone(jobs)
  let policyLock: string | undefined
  const fileLocks = new Set<string>()
  try {
    return await run({
      $queryRaw: async (query: TemplateStringsArray, ...args: any[]) => {
        const sql = query.join('?')
        const [userId, since, limit] = args
        if (sql.includes('UTC_TIMESTAMP(3) AS ts')) return [{ ts: new Date(clock) }]
        if (sql.includes('FROM users')) {
          assert.match(sql, /status = 'active' AND role = 'admin' FOR SHARE/)
          return userId === 'member' ? [] : [{ id: userId }]
        }
        if (sql.includes('FROM ai_automation_policies')) {
          assert.match(sql, /WHERE user_id = \? FOR UPDATE/)
          if (!policies.has(userId)) return []
          policyLock = userId
          return [{ userId }]
        }
        assert.match(sql, /FROM files\s+WHERE user_id = \? AND status = 'active' AND ai_automation_processed_at IS NULL\s+AND uploaded_at > \?/)
        assert.match(sql, /ORDER BY uploaded_at, id LIMIT \? FOR UPDATE SKIP LOCKED/)
        assert.equal(policyLock, userId)
        const selected = [...files.values()].filter(row => row.userId === userId && row.status === 'active' &&
          !row.handled && row.uploadedAt && row.uploadedAt > since)
          .sort((a, b) => Number(a.uploadedAt) - Number(b.uploadedAt) || a.id.localeCompare(b.id)).slice(0, limit)
        selected.forEach(row => fileLocks.add(row.id))
        return selected
      },
      $executeRaw: async ({ sql, values: [userId, ...rest] }: Row) => {
        assert.equal(policyLock, userId)
        if (sql.includes('UPDATE files')) {
          if (failCheckpoint) throw new Error('checkpoint failed')
          for (const id of rest) {
            assert.ok(fileLocks.has(id))
            files.get(id)!.handled = true
          }
          return
        }
        assert.match(sql, /WHERE user_id = \? AND automatic = true AND status IN \('queued', 'leased'\)/)
        for (const job of jobs) {
          if (job.userId === userId && job.automatic && rest.includes(job.task) && ['queued', 'leased'].includes(job.status)) {
            job.automaticRevoked = true
            if (job.status === 'queued') job.status = 'cancelled'
          }
        }
      },
      aiAutomationPolicy: policyStore,
      aiCanonicalPreview: { deleteMany: async ({ where }: Row) => { previewPurges.push(where.userId); return { count: 1 } } },
      compressionJob: { findMany: async () => [] },
      aiAutomationGrant: {
        createMany: async ({ data }: Row) => { windows.push(...data.map((row: Row) => ({ effectiveUntil: null, ...row }))) },
        updateMany: async ({ where, data }: Row) => {
          for (const row of windows) if (row.userId === where.userId && where.task.in.includes(row.task) && row.effectiveUntil === null) Object.assign(row, data)
        },
        deleteMany: async ({ where }: Row) => { windows = windows.filter(row => row.userId !== where.userId || !where.task.in.includes(row.task)) },
        findFirst: async ({ where }: Row) => windows.filter(row => row.userId === where.userId).sort((a, b) => a.effectiveAfter - b.effectiveAfter)[0],
        findMany: async ({ where }: Row) => windows.filter(row => row.userId === where.userId && row.effectiveAfter < where.effectiveAfter.lt &&
          (row.effectiveUntil === null || row.effectiveUntil >= where.OR[1].effectiveUntil.gte)),
      },
      aiLabelTaxonomy: {
        findFirst: async () => ({ version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 }),
        findUnique: async ({ where }: Row) => where.version === DEFAULT_TAXONOMY_V1.version
          ? { version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 } : null,
        createMany: async () => ({ count: 0 }),
      },
      aiJob: {
        updateMany: async ({ where, data }: Row) => {
          assert.deepEqual(where, { userId: owner, automatic: true, videoFaceConsent: true, status: { in: ['queued', 'leased'] } })
          for (const job of jobs) if (job.userId === owner && job.automatic && job.videoFaceConsent && where.status.in.includes(job.status))
            Object.assign(job, data)
        },
        createMany: async ({ data, skipDuplicates }: Row) => {
          assert.equal(skipDuplicates, true)
          let count = 0
          for (const candidate of data) {
            assert.equal(policyLock, candidate.userId)
            assert.ok(fileLocks.has(candidate.fileId))
            const unique = ['fileId', 'task', 'modelId', 'modelRevision']
            if (jobs.some(job => unique.every(key => job[key] === candidate[key]))) continue
            jobs.push({ status: 'queued', ...candidate })
            count++
          }
          return { count }
        },
      },
    })
  } catch (error) {
    jobs = jobSnapshot
    throw error
  }
})

let server: ReturnType<ReturnType<typeof express>['listen']>
let origin: string
before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/system/ai', automationRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  origin = `http://127.0.0.1:${address.port}/system/ai/policy`
})
after(() => server.close())
beforeEach(() => {
  policies.clear()
  files.clear()
  windows = []
  jobs = []
  clock = 1000
  failCheckpoint = false
  previewPurges = []
})

function request(userId?: string, body?: unknown) {
  return fetch(origin, {
    method: body ? 'PUT' : 'GET',
    headers: {
      ...(userId ? { authorization: `Bearer ${signAccessToken({ sub: userId, sid: `${userId}-session` })}` } : {}),
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
}

test('video opt-in starts at consent, admits only faces and revokes queued and leased work', async t => {
  const original = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  t.after(() => {
    if (original === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = original
  })
  const images = configured({ faceConsent: true })
  const videos = { ...images, videoFaceConsent: true }
  delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
  await assert.rejects(replacePolicy(owner, videos), /disabled/)
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  await replacePolicy(owner, images)
  addFile('before', 1500, { mimeType: 'video/mp4' })
  clock = 2000
  await replacePolicy(owner, videos)
  assert.equal((await readPolicy(owner)).videoFaceEnabled, true)
  addFile('a', 2500, { mimeType: 'video/mp4' })
  addFile('b', 2600, { mimeType: 'video/webm' })
  assert.equal((await reconcileUploads(owner)).queued, 2)
  assert.deepEqual(jobs.map(job => [job.fileId, job.task, job.videoFaceConsent]), [['a', 'face.analysis', true], ['b', 'face.analysis', true]])
  Object.assign(jobs[1], { status: 'leased', leaseHash: 'secret' })
  await replacePolicy(owner, images)
  assert.ok(jobs.every(job => job.status === 'cancelled' && job.automaticRevoked && !job.videoFaceConsent && !job.leaseHash))
  assert.deepEqual(previewPurges, [owner])
})

test('revoking face or general consent purges only that owner’s previews', async () => {
  await replacePolicy(owner, configured({ faceConsent: true }))
  await replacePolicy(other, configured({ faceConsent: true }))
  await replacePolicy(owner, configured({ faceConsent: false }))
  await replacePolicy(other, configured({ consent: false, faceConsent: false }))
  assert.deepEqual(previewPurges, [owner, other])
})

test('policy is admin-only, defaults off, and saves six independent owner settings', async () => {
  assert.equal((await request()).status, 401)
  assert.equal((await request('member', configured())).status, 403)
  const start = await request(owner)
  assert.equal(start.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(await start.json(), { ...defaultPolicy(), videoFaceEnabled: false })
  const policy = configured({ consent: false, faceConsent: true })
  assert.equal((await request(owner, { ...policy, tasks: policy.tasks.slice(1) })).status, 400)
  assert.equal((await request(owner, { ...policy, tasks: policy.tasks.map((_, i) => policy.tasks[i === 1 ? 0 : i]) })).status, 400)
  assert.equal(policySchema.safeParse({ ...policy, tasks: policy.tasks.map(row => ({ ...row, enabled: true })) }).success, false,
    'enabling exact tasks without concrete models still fails')
  const saved = await request(owner, policy)
  assert.equal(saved.status, 200)
  // Agnostic rows normalize a legacy concrete pair to '' on save; the exact
  // face row keeps its pair. Reparse so the expectation matches the stored shape.
  const normalized = policySchema.parse(policy)
  assert.deepEqual(await saved.json(), { ...normalized, videoFaceEnabled: false })
  assert.equal(policySchema.safeParse({ ...policy, videoFaceConsent: true }).success, false)
  assert.deepEqual(await (await request(other)).json(), { ...defaultPolicy(), videoFaceEnabled: false })
  assert.equal(windows.length, 0, 'preferences and face consent alone do not grant automation')
})

test('recovery honors upload time, owner and MIME; agnostic revision changes do not reprocess prior uploads', async () => {
  await replacePolicy(owner, configured())
  addFile('imported', null)
  addFile('old', 999)
  addFile('at-opt-in', 1000)
  addFile('during-v1', 1500)
  addFile('other-owner', 2500, { userId: other })
  addFile('document', 2500, { mimeType: 'application/pdf' })
  addFile('deleted', 2500, { status: 'deleted' })
  clock = 2000
  await replacePolicy(owner, configured({ revision: 'V2' }))
  addFile('during-v2', 2500)
  assert.deepEqual(await reconcileUploads(owner), { queued: 2, more: false })
  assert.deepEqual(await reconcileUploads(owner), { queued: 0, more: false })
  // Simulate a transaction that committed out of order, after V2 was handled.
  addFile('late-v1', 1600)
  assert.deepEqual(await reconcileUploads(owner), { queued: 1, more: false })
  assert.deepEqual(jobs.map(row => [row.fileId, row.task, row.modelRevision]), [
    // Classification is model-agnostic: revision changes create no new
    // identity, so all three queue on the canonical '' key while the
    // upload-time windows still decide eligibility.
    ['during-v1', 'image.classification', ''], ['during-v2', 'image.classification', ''], ['late-v1', 'image.classification', ''],
  ])
})

test('face-only revocation stops queued auto jobs and abandons backlog without affecting manual jobs', async () => {
  await replacePolicy(owner, configured({ faceConsent: true }))
  addFile('one', 1200)
  addFile('two', 1200)
  await reconcileUploads(owner)
  jobs.find(job => job.fileId === 'two' && job.task === 'face.analysis')!.status = 'leased'
  jobs.push({ fileId: 'manual', userId: owner, task: 'face.analysis', status: 'queued', automatic: false })
  jobs.push({ fileId: 'other', userId: other, task: 'face.analysis', status: 'queued', automatic: true })
  addFile('backlog', 1300)
  clock = 2000
  await replacePolicy(owner, configured())
  assert.deepEqual(jobs.filter(job => job.task === 'face.analysis').map(job => [job.fileId, job.status, job.automaticRevoked]), [
    ['one', 'cancelled', true], ['two', 'leased', true], ['manual', 'queued', undefined], ['other', 'queued', undefined],
  ])
  clock = 3000
  await replacePolicy(owner, configured({ faceConsent: true }))
  addFile('new', 3500)
  assert.deepEqual(await reconcileUploads(owner), { queued: 3, more: false })
  assert.deepEqual(jobs.filter(job => job.task === 'face.analysis').map(job => job.fileId), ['one', 'two', 'manual', 'other', 'new'])
  assert.ok(jobs.filter(job => job.task === 'image.classification').every(job => job.status === 'queued'))
  assert.equal((await readPolicy(owner)).faceConsent, true)
})

test('checkpoint failures recover atomically and migrated "" identities are not revived or duplicated', async () => {
  await replacePolicy(owner, configured())
  addFile('manual', 1100)
  addFile('gone', 1200)
  addFile('fresh', 1300)
  // Post-migration queue keys: manual/gone already occupy the canonical
  // '' identity, so automation must not revive or duplicate either row.
  jobs.push(...['manual', 'gone'].map(fileId => ({
    fileId, userId: owner, task: 'image.classification', modelId: '', modelRevision: '',
    status: fileId === 'manual' ? 'queued' : 'deleted', automatic: false,
  })))
  failCheckpoint = true
  await assert.rejects(reconcileUploads(owner), /checkpoint failed/)
  assert.equal(jobs.length, 2)
  failCheckpoint = false
  assert.deepEqual(await reconcileUploads(owner), { queued: 1, more: false })
  assert.deepEqual(await reconcileUploads(owner), { queued: 0, more: false })
  assert.deepEqual(jobs.map(job => [job.status, job.automatic]), [['queued', false], ['deleted', false], ['queued', true]])
})

test('all six tasks queue independently; global revocation stops only pending automatic work', async () => {
  const policy = {
    consent: true, faceConsent: true, videoFaceConsent: false,
    tasks: defaultPolicy().tasks.map((row, index) => row.task === 'face.analysis'
      ? { ...faceGrant, enabled: true } : { ...row, enabled: true, modelId: `model/${index}`, modelRevision: 'v1' }),
  }
  await replacePolicy(owner, policy)
  addFile('six-tasks', 1100)
  assert.deepEqual(await reconcileUploads(owner), { queued: 6, more: false })
  assert.deepEqual(jobs.map(job => [job.task, job.modelId]), policy.tasks.map(row => [row.task,
    ['image.embedding', 'face.analysis'].includes(row.task) ? row.modelId : '']))
  jobs[0].status = 'completed'
  jobs[1].automatic = false
  clock = 1200
  await replacePolicy(owner, { ...policy, consent: false })
  addFile('revoked', 1300)
  assert.deepEqual(await reconcileUploads(owner), { queued: 0, more: false })
  assert.deepEqual(jobs.map(job => job.status), ['completed', 'queued', 'cancelled', 'cancelled', 'cancelled', 'cancelled'])
})
