import { afterAll, beforeAll, beforeEach, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { once } from 'node:events'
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
const { loadProfileCatalog, profileId } = require('../../src/modules/ai/profile-catalog.js') as typeof import('../../src/modules/ai/profile-catalog.js')
const { signAccessToken } = require('../../src/utils/jwt.js') as typeof import('../../src/utils/jwt.js')
const { errorMiddleware } = require('../../src/middleware/error.middleware.js') as typeof import('../../src/middleware/error.middleware.js')

const owner = 'owner'
const other = 'other'
const faceId = profileId(faceGrant)
const embeddingA = { task: 'image.embedding', modelId: 'xenova/clip-vit-base-patch32', modelRevision: 'quantized-6b7c52' } as const
const embeddingS = { task: 'image.embedding', modelId: 'google/siglip2-base-patch16-224', modelRevision: 'cpu-v1' } as const
type Row = Record<string, any>
type FileRow = { id: string; userId: string; uploadedAt: Date | null; mimeType: string; status: string; handled: boolean; provider: string; pendingSha256: string | null }
const policies = new Map<string, Policy>()
const files = new Map<string, FileRow>()
const ownerProfiles = new Map<string, Row>()
let windows: Row[] = []
let jobs: Row[] = []
let clock = 1000
let failCheckpoint = false
let previewPurges: Row[] = []

function addFile(id: string, timestamp: number | null, fields: Partial<FileRow> = {}) {
  files.set(id, {
    id, userId: owner, uploadedAt: timestamp === null ? null : new Date(timestamp),
    mimeType: 'image/jpeg', status: 'active', handled: false, provider: 's3', pendingSha256: null, ...fields,
  })
}

function configured({ consent = true, faceConsent = false, embedding = null as string | null } = {}): Policy {
  return {
    policyVersion: 0, consent, faceConsent, videoFaceConsent: false, tasks: defaultPolicy().tasks.map(row =>
      row.task === 'face.analysis' ? { ...row, profileId: faceId, enabled: true }
        : row.task === 'image.embedding' ? { ...row, profileId: embedding, enabled: embedding !== null }
          : row.task === 'image.classification' ? { ...row, enabled: true } : row),
  }
}

function savePolicy(userId: string, policy: Policy) {
  return replacePolicy(userId, { ...policy, policyVersion: policies.get(userId)?.policyVersion ?? 0 })
}

const policyStore = {
  findUnique: async ({ where }: Row) => policies.get(where.userId) ?? null,
  findUniqueOrThrow: async ({ where }: Row) => policies.get(where.userId),
  createMany: async ({ data: [{ userId, ...policy }] }: Row) => { if (!policies.has(userId)) policies.set(userId, policy as Policy) },
  update: async ({ where, data }: Row) => policies.set(where.userId, data),
}
Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => ({ status: 'active', role: where.id === 'member' ? 'user' : 'admin' }))

// In-memory stand-in for persistence, with assertions on the locking/predicate
// contracts and simulated rollback if the durable acknowledgment fails.
Reflect.set(prisma, '$transaction', async (run: (tx: Row) => Promise<unknown>, options: Row) => {
  assert.ok(['ReadCommitted', 'RepeatableRead'].includes(options.isolationLevel))
  const jobSnapshot = structuredClone(jobs)
  const windowSnapshot = structuredClone(windows)
  const policySnapshot = structuredClone(policies)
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
        if (sql.includes('FROM ai_owner_profiles')) return [ownerProfiles.get(`${userId}:${since}`)]
        assert.match(sql, /FROM files\s+WHERE user_id = \? AND status = 'active' AND ai_automation_processed_at IS NULL AND provider = 's3' AND pending_sha256 IS NULL\s+AND uploaded_at > \?/)
        assert.match(sql, /ORDER BY uploaded_at, id LIMIT \? FOR UPDATE SKIP LOCKED/)
        assert.equal(policyLock, userId)
        const selected = [...files.values()].filter(row => row.userId === userId && row.status === 'active' &&
          row.provider === 's3' && row.pendingSha256 === null && !row.handled && row.uploadedAt && row.uploadedAt > since)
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
      aiOwnerProfile: { createMany: async ({ data }: Row) => {
        for (const { userId, profileId } of data) {
          const key = `${userId}:${profileId}`
          if (!ownerProfiles.has(key)) ownerProfiles.set(key, { disposition: 'available', scopeEpoch: 0 })
        }
      } },
      aiCanonicalPreview: { deleteMany: async ({ where }: Row) => { previewPurges.push(where); return { count: 1 } } },
      compressionJob: { findMany: async () => [] },
      aiAutomationGrant: {
        createMany: async ({ data }: Row) => { windows.push(...data.map((row: Row) => ({ effectiveUntil: null, ...row }))) },
        updateMany: async ({ where, data }: Row) => {
          let count = 0
          for (const row of windows) if (row.userId === where.userId && where.task.in.includes(row.task) && row.effectiveUntil === null &&
            row.effectiveAfter < where.effectiveAfter.lt) { Object.assign(row, data); count++ }
          return { count }
        },
        deleteMany: async ({ where }: Row) => { windows = windows.filter(row => row.userId !== where.userId || !where.task.in.includes(row.task)) },
        findFirst: async ({ where }: Row) => windows.filter(row => row.userId === where.userId).sort((a, b) => a.effectiveAfter - b.effectiveAfter)[0],
        findMany: async ({ where, distinct, orderBy, select, take }: Row) => {
          const grants = windows.filter(row => row.userId === where.userId)
          if (where.effectiveUntil === null) {
            assert.deepEqual(orderBy, [{ task: 'asc' }, { profileId: 'asc' }])
            assert.deepEqual(select, { task: true, profileId: true, effectiveAfter: true })
            assert.equal(take, 6)
            return grants.filter(row => where.task.in.includes(row.task) && row.effectiveUntil === null)
              .sort((left, right) => left.task.localeCompare(right.task))
              .slice(0, take).map(({ task, profileId, effectiveAfter }) => ({ task, profileId, effectiveAfter }))
          }
          if (distinct) return [...new Set(grants.map(grant => grant.profileId).filter(Boolean))].map(profileId => ({ profileId }))
          return grants.filter(row => row.effectiveAfter < where.effectiveAfter.lt &&
            (row.effectiveUntil === null || row.effectiveUntil >= where.OR[1].effectiveUntil.gte))
        },
      },
      aiLabelTaxonomy: {
        findFirst: async () => ({ version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 }),
        findUnique: async ({ where }: Row) => where.version === DEFAULT_TAXONOMY_V1.version
          ? { version: DEFAULT_TAXONOMY_V1.version, document: DEFAULT_TAXONOMY_V1 } : null,
        createMany: async () => ({ count: 0 }),
      },
      aiJob: {
        groupBy: async ({ by, where, orderBy, _count, take }: Row) => {
          assert.deepEqual(by, ['task', 'profileId', 'status'])
          assert.deepEqual(orderBy, [{ task: 'asc' }, { profileId: 'asc' }, { status: 'asc' }])
          assert.deepEqual(where, { userId: where.userId, automatic: true, automaticRevoked: false, status: { in: ['queued', 'leased'] } })
          assert.deepEqual(_count, { _all: true })
          assert.equal(take, 129)
          if (options.isolationLevel === 'ReadCommitted') assert.equal(policyLock, where.userId)
          const groups = new Map<string, Row>()
          for (const { userId, automatic, automaticRevoked, task, profileId, status } of jobs) {
            if (userId !== where.userId || !automatic || automaticRevoked || !where.status.in.includes(status)) continue
            const key = JSON.stringify([task, profileId, status])
            const group = groups.get(key) ?? { task, profileId, status, _count: { _all: 0 } }
            group._count._all++
            groups.set(key, group)
          }
          return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).slice(0, take).map(([, row]) => row)
        },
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
    windows = windowSnapshot
    policies.clear()
    for (const [userId, policy] of policySnapshot) policies.set(userId, policy)
    throw error
  }
})

let server: ReturnType<ReturnType<typeof express>['listen']>
let origin: string
beforeAll(async () => {
  await loadProfileCatalog()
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
afterAll(() => server.close())
beforeEach(() => {
  policies.clear()
  files.clear()
  ownerProfiles.clear()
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

test('video opt-in starts at consent, admits only faces and revokes queued and leased work', async () => {
  const original = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  onTestFinished(() => {
    if (original === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = original
  })
  const images = configured({ faceConsent: true })
  const videos = { ...images, videoFaceConsent: true }
  delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
  await assert.rejects(replacePolicy(owner, videos), /disabled/)
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  await savePolicy(owner, images)
  addFile('before', 1500, { mimeType: 'video/mp4' })
  clock = 2000
  await savePolicy(owner, videos)
  assert.equal((await readPolicy(owner)).videoFaceEnabled, true)
  addFile('a', 2500, { mimeType: 'video/mp4' })
  addFile('b', 2600, { mimeType: 'video/webm' })
  assert.equal((await reconcileUploads(owner)).queued, 2)
  assert.deepEqual(jobs.map(job => [job.fileId, job.task, job.videoFaceConsent]), [['a', 'face.analysis', true], ['b', 'face.analysis', true]])
  Object.assign(jobs[1], { status: 'leased', leaseHash: 'secret' })
  await savePolicy(owner, images)
  assert.ok(jobs.every(job => job.status === 'cancelled' && job.automaticRevoked && !job.videoFaceConsent && !job.leaseHash))
  assert.deepEqual(previewPurges, [{ userId: owner, file: { mimeType: { startsWith: 'video/' } } }])
})

test('revoking face or general consent purges only that owner’s previews', async () => {
  await savePolicy(owner, configured({ faceConsent: true }))
  await savePolicy(other, configured({ faceConsent: true }))
  clock++
  await savePolicy(owner, configured({ faceConsent: false }))
  await savePolicy(other, configured({ consent: false, faceConsent: false }))
  assert.deepEqual(previewPurges, [{ userId: owner }, { userId: other }])
})

test('policy is admin-only, defaults off, and saves six independent owner settings', async () => {
  assert.equal((await request()).status, 401)
  assert.equal((await request('member', configured())).status, 403)
  const start = await request(owner)
  assert.equal(start.headers.get('cache-control'), 'private, no-store')
  const emptySnapshot = { backlog: [], backlogTruncated: false, activeGrants: [] }
  assert.deepEqual(await start.json(), { ...defaultPolicy(), videoFaceEnabled: false, ...emptySnapshot })
  const policy = configured({ consent: false, faceConsent: true })
  assert.equal((await request(owner, { ...policy, tasks: policy.tasks.slice(1) })).status, 400)
  assert.equal((await request(owner, { ...policy, tasks: policy.tasks.map((_, i) => policy.tasks[i === 1 ? 0 : i]) })).status, 400)
  assert.equal(policySchema.safeParse({ ...policy, tasks: policy.tasks.map(row => ({ ...row, enabled: true })) }).success, false,
    'enabling exact tasks without concrete models still fails')
  const saved = await request(owner, policy)
  assert.equal(saved.status, 200)
  const normalized = policySchema.parse(policy)
  assert.deepEqual(await saved.json(), {
    ...normalized, policyVersion: 1, effectiveAt: new Date(clock).toISOString(), videoFaceEnabled: false, ...emptySnapshot,
  })
  assert.equal((await request(owner, policy)).status, 409)
  assert.equal((await request(owner, { ...policy, policyVersion: 1 })).status, 200)
  assert.equal((await readPolicy(owner)).policyVersion, 1, 'an identical save is a no-op')
  assert.equal(policySchema.safeParse({ ...policy, tasks: policy.tasks.map(row => row.task === 'image.classification'
    ? { ...row, modelId: 'old', modelRevision: 'v1' } : row) }).success, false)
  assert.equal(policySchema.safeParse({ ...policy, videoFaceConsent: true }).success, false)
  assert.deepEqual(await (await request(other)).json(), { ...defaultPolicy(), videoFaceEnabled: false, ...emptySnapshot })
  assert.equal(windows.length, 0, 'preferences and face consent alone do not grant automation')
})

for (const videoEnabled of [false, true]) test(`automatic face switch derives permissions (video enabled: ${videoEnabled})`, async () => {
  const original = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  onTestFinished(() => {
    if (original === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = original
  })
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = String(videoEnabled)
  const tasks = configured().tasks
  const first = await request(owner, { policyVersion: 0, tasks })
  assert.equal(first.status, 200)
  const permissions = z.object({ policyVersion: z.number(), faceConsent: z.boolean(), videoFaceConsent: z.boolean() })
  const saved = permissions.parse(await first.json())
  assert.equal(saved.faceConsent, true)
  assert.equal(saved.videoFaceConsent, videoEnabled)
  const off = await request(owner, { policyVersion: saved.policyVersion, tasks: defaultPolicy().tasks })
  assert.equal(off.status, 200)
  assert.equal(permissions.parse(await off.json()).faceConsent, false)
})

test('task switches authorize only selected work without a global consent input', async () => {
  const legacy = configured({ consent: false, faceConsent: true })
  assert.equal((await request(owner, legacy)).status, 200)
  assert.equal(windows.length, 0)
  const defaults = defaultPolicy()
  const body = { policyVersion: 1, faceConsent: false, videoFaceConsent: false,
    tasks: defaults.tasks.map(row => row.task === 'image.ocr' ? { ...row, enabled: true } : row) }
  const response = await request(owner, body)
  assert.equal(response.status, 200)
  assert.equal((await readPolicy(owner)).consent, true)
  assert.deepEqual(windows.map(row => row.task), ['image.ocr'])
  const stopped = await request(owner, { ...body, policyVersion: 2, tasks: defaults.tasks })
  assert.equal(stopped.status, 200)
  assert.equal((await readPolicy(owner)).consent, false)
  assert.equal(windows.length, 0)
})

test('policy snapshots include automatic outstanding work by profile without opening a window on a no-op', async () => {
  const profileA = profileId(embeddingA)
  const profileS = profileId(embeddingS)
  const initial = configured({ embedding: profileA })
  assert.equal((await request(owner, initial)).status, 200)
  addFile('prior', 1500)
  await reconcileUploads(owner)
  jobs.find(job => job.task === 'image.embedding')!.status = 'leased'
  jobs.push(
    { userId: owner, task: 'image.embedding', profileId: profileA, automatic: false, status: 'queued' },
    { userId: owner, task: 'image.embedding', profileId: profileA, automatic: true, automaticRevoked: true, status: 'leased' },
    { userId: owner, task: 'image.embedding', profileId: profileA, automatic: true, status: 'completed' },
    { userId: other, task: 'image.embedding', profileId: profileA, automatic: true, status: 'queued' },
  )
  clock = 2000
  const input = { ...configured({ embedding: profileS }), policyVersion: 1 }
  const response = await request(owner, input)
  assert.equal(response.status, 200)
  const policyJson = z.record(z.string(), z.unknown())
  const changed = policyJson.parse(await response.json())
  assert.equal(changed.effectiveAt, new Date(clock).toISOString())
  const activeGrants = [
    { task: 'image.classification', profileId: null, effectiveAfter: new Date(1000).toISOString() },
    { task: 'image.embedding', profileId: profileS, effectiveAfter: changed.effectiveAt },
  ]
  assert.deepEqual(changed.activeGrants, activeGrants)
  assert.deepEqual(changed.backlog, [
    { task: 'image.classification', profileId: null, queued: 1, leased: 0 },
    { task: 'image.embedding', profileId: profileA, queued: 0, leased: 1 },
  ])
  addFile('later', 2500)
  await reconcileUploads(owner)
  const read = policyJson.parse(await (await request(owner)).json())
  const pinnedBacklog = [
    { task: 'image.embedding', profileId: profileA, queued: 0, leased: 1 },
    { task: 'image.embedding', profileId: profileS, queued: 1, leased: 0 },
  ].sort((left, right) => left.profileId.localeCompare(right.profileId))
  assert.deepEqual(read.backlog, [
    { task: 'image.classification', profileId: null, queued: 2, leased: 0 },
    ...pinnedBacklog,
  ])
  assert.deepEqual(read.activeGrants, activeGrants)
  assert.equal(read.backlogTruncated, false)
  clock = 3000
  const noOp = await request(owner, { ...input, policyVersion: 2 })
  assert.equal(noOp.status, 200)
  assert.deepEqual(await noOp.json(), read)
  assert.ok(!Object.hasOwn(read, 'effectiveAt'))
  for (const field of ['backlog', 'backlogTruncated', 'activeGrants', 'effectiveAt']) {
    assert.equal((await request(owner, { ...input, policyVersion: 2, [field]: changed[field] })).status, 400)
  }
})

test('policy backlog is bounded without reporting a partial task/profile count', async () => {
  const profile = (index: number) => index.toString(16).padStart(64, '0')
  for (let index = 0; index < 128; index++) {
    jobs.push({ userId: owner, task: 'face.analysis', profileId: profile(index), automatic: true, status: 'leased' })
  }
  jobs.push({ userId: owner, task: 'face.analysis', profileId: profile(127), automatic: true, status: 'queued' })
  const { backlog, backlogTruncated } = await readPolicy(owner)
  assert.equal(backlogTruncated, true)
  assert.equal(backlog.length, 127)
  assert.equal(backlog.at(-1)?.profileId, profile(126))
  assert.ok(backlog.every(row => row.leased === 1 && row.queued === 0))
})

test('automation waits for verified S3 uploads without consuming the checkpoint', async () => {
  await savePolicy(owner, configured())
  addFile('google', 1100, { provider: 'google' })
  addFile('pending', 1100, { pendingSha256: 'a'.repeat(64) })
  assert.deepEqual(await reconcileUploads(owner), { queued: 0, more: false })
  assert.ok([...files.values()].every(row => !row.handled))
  files.get('pending')!.pendingSha256 = null
  assert.deepEqual(await reconcileUploads(owner), { queued: 1, more: false })
  assert.equal(jobs[0].fileId, 'pending')
  assert.equal(files.get('google')!.handled, false)
})

test('recovery honors upload time, owner and MIME across A → S → A', async () => {
  const a = configured({ embedding: profileId(embeddingA) })
  const s = configured({ embedding: profileId(embeddingS) })
  await savePolicy(owner, a)
  addFile('imported', null)
  addFile('old', 999)
  addFile('at-opt-in', 1000)
  addFile('during-v1', 1500)
  addFile('other-owner', 2500, { userId: other })
  addFile('document', 2500, { mimeType: 'application/pdf' })
  addFile('deleted', 2500, { status: 'deleted' })
  clock = 2000
  await savePolicy(owner, s)
  await assert.rejects(savePolicy(owner, a), /new clock tick/)
  addFile('boundary-a', 2000)
  addFile('during-v2', 2500)
  clock = 3000
  await savePolicy(owner, a)
  addFile('boundary-s', 3000)
  addFile('back-to-a', 3001)
  assert.deepEqual(await reconcileUploads(owner), { queued: 10, more: false })
  assert.deepEqual(await reconcileUploads(owner), { queued: 0, more: false })
  // Simulate a transaction that committed out of order, after V2 was handled.
  addFile('late-v1', 1600)
  assert.deepEqual(await reconcileUploads(owner), { queued: 2, more: false })
  assert.deepEqual(jobs.filter(row => row.task === 'image.embedding').map(row => [row.fileId, row.profileId, row.modelId]), [
    ['during-v1', profileId(embeddingA), embeddingA.modelId], ['boundary-a', profileId(embeddingA), embeddingA.modelId],
    ['during-v2', profileId(embeddingS), embeddingS.modelId], ['boundary-s', profileId(embeddingS), embeddingS.modelId],
    ['back-to-a', profileId(embeddingA), embeddingA.modelId], ['late-v1', profileId(embeddingA), embeddingA.modelId],
  ])
  assert.ok(jobs.filter(row => row.task === 'image.classification').every(row => row.profileId === null && row.modelId === ''))
})

test('face-only revocation stops queued auto jobs and abandons backlog without affecting manual jobs', async () => {
  await savePolicy(owner, configured({ faceConsent: true }))
  addFile('one', 1200)
  addFile('two', 1200)
  await reconcileUploads(owner)
  jobs.find(job => job.fileId === 'two' && job.task === 'face.analysis')!.status = 'leased'
  jobs.push({ fileId: 'manual', userId: owner, task: 'face.analysis', status: 'queued', automatic: false })
  jobs.push({ fileId: 'other', userId: other, task: 'face.analysis', status: 'queued', automatic: true })
  addFile('backlog', 1300)
  clock = 2000
  await savePolicy(owner, configured())
  assert.deepEqual(jobs.filter(job => job.task === 'face.analysis').map(job => [job.fileId, job.status, job.automaticRevoked]), [
    ['one', 'cancelled', true], ['two', 'leased', true], ['manual', 'queued', undefined], ['other', 'queued', undefined],
  ])
  clock = 3000
  await savePolicy(owner, configured({ faceConsent: true }))
  addFile('new', 3500)
  assert.deepEqual(await reconcileUploads(owner), { queued: 3, more: false })
  assert.deepEqual(jobs.filter(job => job.task === 'face.analysis').map(job => job.fileId), ['one', 'two', 'manual', 'other', 'new'])
  assert.ok(jobs.filter(job => job.task === 'image.classification').every(job => job.status === 'queued'))
  assert.equal((await readPolicy(owner)).faceConsent, true)
})

test('checkpoint failures recover atomically and existing open jobs are not revived or duplicated', async () => {
  await savePolicy(owner, configured())
  addFile('manual', 1100)
  addFile('gone', 1200)
  addFile('fresh', 1300)
  jobs.push(...['manual', 'gone'].map(fileId => ({
    fileId, userId: owner, task: 'image.classification', profileId: null, modelId: '', modelRevision: '',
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
  const initial = configured({ faceConsent: true, embedding: profileId(embeddingA) })
  const policy = { ...initial, tasks: initial.tasks.map(row => ({ ...row, enabled: true })) }
  await savePolicy(owner, policy)
  addFile('six-tasks', 1100)
  assert.deepEqual(await reconcileUploads(owner), { queued: 6, more: false })
  assert.deepEqual(jobs.map(job => [job.task, job.profileId]), policy.tasks.map(row => [row.task, 'profileId' in row ? row.profileId : null]))
  jobs[0].status = 'completed'
  jobs[1].automatic = false
  clock = 1200
  await savePolicy(owner, { ...policy, consent: false })
  addFile('revoked', 1300)
  assert.deepEqual(await reconcileUploads(owner), { queued: 0, more: false })
  assert.deepEqual(jobs.map(job => job.status), ['completed', 'queued', 'cancelled', 'cancelled', 'cancelled', 'cancelled'])
})
