import { afterAll, afterEach, beforeAll, describe, mock, onTestFinished, spyOn, test } from 'bun:test'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { faceGrant, faceQuality, faceVector } from './face-fixture.js'
import type { RegisteredWorker } from '@prisma/client'
import express from 'express'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Point, VectorConfig } from '../../src/modules/ai/vector/types.js'

import { findProfile, loadProfileCatalog, profileDigest, profiles } from '../../src/modules/ai/profile-catalog.js'
import { resultSourceVersion } from '../../src/modules/ai/result-source.js'

const testDatabase = process.env.AI_JOB_TEST_DATABASE_URL
if (testDatabase) {
  Object.assign(process.env, { AI_ENABLED: 'true', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(), TOKEN_ENCRYPTION_KEY: randomUUID() })
  const url = new URL(testDatabase)
  assert.equal(url.protocol, 'mysql:')
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/ai_job_test\w*$/)
  assert.equal(url.search, '', 'Database URL options may override the local connection')
}
// Set the disposable test URL before importing Prisma.
process.env.DATABASE_URL = testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/ai_job_test'

const modules = Promise.all([
  import('../../src/config/prisma.js'), import('../../src/middleware/error.middleware.js'),
  import('../../src/modules/ai/job.routes.js'), import('../../src/modules/ai/worker-auth.js'),
])
afterAll(async () => {
  const [{ prisma }] = await modules
  await prisma.$disconnect()
})
beforeAll(loadProfileCatalog)
const digest = (character = 'a', timestampMs = 0) => ({ digest: character.repeat(64), timestampMs })

const leaseSchema = z.object({
  id: z.string(), leaseToken: z.string(), leaseExpiresAt: z.string(),
  modelId: z.string(), task: z.string(), attempt: z.number(), input: z.record(z.string(), z.unknown()),
  profileDigest: z.string().optional(),
})
const claimResponse = z.object({ job: leaseSchema.nullable() })

function requiredLease({ json }: { json: unknown }) {
  const { job } = claimResponse.parse(json)
  assert.ok(job, 'expected a claimed job')
  return job
}

async function serveJobs() {
  const [, { errorMiddleware }, { jobRouter }] = await modules
  const app = express()
  app.use(express.json())
  app.use('/worker/v2/ai', jobRouter)
  app.post('/worker/v2/ai/register', (_req, res) => { res.sendStatus(204) })
  app.use(errorMiddleware)

  const server = app.listen(0, '127.0.0.1')
  const closed = once(server, 'close')
  onTestFinished(async () => {
    server.close()
    await closed
  })
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return async (path: string, session?: string, body?: unknown, lease?: string) => {
    const headers = new Headers()
    headers.set('X-AI-Schema-Version', '4')
    if (session) headers.set('Authorization', `Bearer ${session}`)
    if (body !== undefined) headers.set('Content-Type', 'application/json')
    if (lease) headers.set('X-Worker-Lease', lease)
    const res = await fetch(`http://127.0.0.1:${port}/worker/v2/ai${path}`, {
      method: 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    })
    return { status: res.status, json: res.status === 204 ? null : await res.json() }
  }
}

test('job routes require a session without intercepting unrelated worker routes', async () => {
  const post = await serveJobs()
  assert.equal((await post('/claim')).status, 401)
  assert.equal((await post('/register')).status, 204)
})

test('claims and completions reject malformed requests before accessing the queue', async () => {
  const [{ prisma }, , , { issueToken, tokenHash }] = await modules
  const session = issueToken()
  const find = prisma.registeredWorker.findFirst
  const transaction = prisma.$transaction
  onTestFinished(() => {
    prisma.registeredWorker.findFirst = find
    prisma.$transaction = transaction
  })
  prisma.registeredWorker.findFirst = (async () => ({
    status: 'active', managedKey: null, sessionHash: tokenHash(session), sessionExpiresAt: new Date(Date.now() + 60_000),
    grants: [{ task: 'image.classification', modelId: 'test', modelRevision: 'V1' }],
    user: { status: 'active', role: 'admin' },
  })) as unknown as typeof find
  const post = await serveJobs()
  const tx = mock(async () => { throw new Error('Unexpected transaction') })
  prisma.$transaction = tx
  const claim = '/claim'
  const job = `/jobs/${randomUUID()}`
  const result = { taxonomyVersion: 1, labels: [{ label: 'person', score: 0.5 }] }
  assert.equal((await post(claim, session, { waitSeconds: 21 })).status, 400)
  assert.equal((await post(claim, session, { waitSeconds: 0.5 })).status, 400)
  assert.equal((await post(claim, session, { waitSeconds: 1, userId: randomUUID() })).status, 400)
  assert.equal((await post(`${job}/cancel`, session, { extra: true }, issueToken())).status, 400)
  assert.equal((await post(`${job}/retry`, session, { extra: true }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 1, result }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 999, result }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 2, result }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 4, result: [] }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 4, result })).status, 409)
  assert.equal(tx.mock.calls.length, 0)
})

test('builtin profile digests match the shared worker fixture', async () => {
  const path = join(__dirname, '../../../contracts/ai/profile-digests.fixture.json')
  const fixtures = JSON.parse(await readFile(path, 'utf8')) as Array<Parameters<typeof findProfile>[0] & { profileDigest: string }>
  assert.ok(fixtures.length > 0)
  for (const fixture of fixtures) {
    const profile = findProfile(fixture)
    assert.ok(profile)
    assert.equal(profileDigest(profile), fixture.profileDigest)
  }
})

test('claims advertise the rendition for the exact task grant and exclude revoked work', async () => {
  const [{ prisma }] = await modules
  const { claimJob } = await import('../../src/modules/ai/job-service.js')
  const at = new Date()
  const worker = { id: 'worker', userId: 'owner', status: 'active', managedKey: null, maxConcurrency: 1,
    sessionHash: 'test-session', sessionExpiresAt: new Date(at.getTime() + 60_000), grants: [] } as unknown as RegisteredWorker
  for (const [task, rendition] of [
    ['image.classification', 'preview-384'], ['image.embedding', 'preview-384'],
    ['image.object_detection', 'preview-384'], ['image.caption', 'preview-384'],
    ['image.ocr', 'preview-1536'], ['face.analysis', 'preview-1536'],
  ]) {
    const profile = profiles().find(profile => profile.task === task)
    const grant = { task, modelId: profile?.modelId ?? 'test', modelRevision: profile?.modelRevision ?? 'V1' }
    worker.grants = [grant]
    const file = { id: 'file', userId: worker.userId, provider: 's3', connectedAccountId: 'account',
      providerFileId: 'object', checksum: null, sizeBytes: 1n, mimeType: 'image/jpeg', compressedVersion: null }
    const candidate = { ...file, fileId: file.id, jobId: 'job', task: grant.task, modelId: grant.modelId,
      modelRevision: grant.modelRevision, priority: 10, availableAt: at, createdAt: at, compressionDeadline: null,
      profileId: profile?.id ?? null, sourceVersion: null, scopeEpoch: null }
    const tx = {
      $queryRaw: async (query: TemplateStringsArray | { sql: string }) => {
        const sql = 'sql' in query ? query.sql : query.join('?')
        if (sql.includes('SELECT id FROM workers')) return [{ id: worker.id }]
        if (sql.includes('FROM users')) return [{ status: 'active', role: 'admin' }]
        if (sql.includes('UTC_TIMESTAMP')) return [{ ts: at }]
        if (sql.trimStart().startsWith('SELECT scope_epoch AS scopeEpoch FROM ai_owner_profiles')) return [{ scopeEpoch: 1 }]
        if (sql.includes('FROM ai_jobs') && sql.includes("'leased'")) return []
        if (sql.includes('FROM files')) return [file]
        if (sql.includes("'queued'")) {
          assert.match(sql, /j\.automatic_revoked = FALSE/)
          assert.doesNotMatch(sql, /managed_key = 'cloud'/)
          return [candidate]
        }
        throw new Error('Unexpected query')
      },
      registeredWorker: { findUniqueOrThrow: async () => worker },
      workerPolicy: { findUnique: async () => null },
      compressionJob: { findMany: async () => [] },
      aiJob: { count: async () => 0, update: async ({ data }: any) => ({ ...grant, id: 'job', attempt: 1, taxonomyVersion: 1,
        profileId: candidate.profileId, executionModelId: data.executionModelId, executionModelRevision: data.executionModelRevision }) },
    }
    const original = prisma.$transaction
    Reflect.set(prisma, '$transaction', async <T>(run: (value: typeof tx) => Promise<T>) => run(tx))
    try {
      const claim = await claimJob(worker, new AbortController().signal)
      assert.deepEqual(claim?.input, { type: 'image', rendition, mimeType: 'image/webp' })
      assert.equal(claim?.schemaVersion, 4)
      assert.ok(claim)
      if (profile) assert.equal(claim.profileDigest, profileDigest(profile))
      else assert.equal(Object.hasOwn(claim, 'profileDigest'), false)
      if (task === 'image.classification') assert.equal(claim?.taxonomyVersion, 1)
      else assert.equal(Object.hasOwn(claim ?? {}, 'taxonomyVersion'), false)
    } finally {
      prisma.$transaction = original
    }
  }
})

test('revoked automatic leases cancel, and renewal cannot extend beyond the original attempt', async () => {
  const { Prisma } = await import('@prisma/client')
  const [{ prisma }, , , { tokenHash }] = await modules
  const { actOnLease, reapExpiredJobLeases, MAX_LEASE_LIFETIME_MS } = await import('../../src/modules/ai/job-service.js')
  const at = new Date()
  const grant = { task: 'image.ocr' as const, modelId: 'test', modelRevision: 'V1' }
  const worker = { id: 'worker', userId: 'owner', status: 'active', managedKey: null, grants: [grant],
    sessionHash: 'test-session', sessionExpiresAt: new Date(at.getTime() + 60_000) } as unknown as RegisteredWorker
  const token = 'test-lease'
  const job = { ...grant, id: 'job', userId: worker.userId, workerId: worker.id, fileId: 'file', attempt: 1,
    executionModelId: grant.modelId, executionModelRevision: grant.modelRevision,
    startedAt: at, createdAt: new Date(at.getTime() - MAX_LEASE_LIFETIME_MS), status: 'leased',
    frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }], automaticRevoked: true,
    leaseHash: tokenHash(token), leaseExpiresAt: worker.sessionExpiresAt }
  const expired = { ...job, leaseExpiresAt: new Date(at.getTime() - 60_000) }
  const file = { id: job.fileId, userId: worker.userId, provider: 's3', connectedAccountId: 'account',
    providerFileId: 'object', checksum: null, sizeBytes: 1n, mimeType: 'image/png', compressedVersion: null }
  Object.assign(job, { profileId: null, sourceVersion: resultSourceVersion(file) })
  const update = mock(async (_: unknown) => undefined)
  const execute = mock(async (_: unknown) => 1)
  const tx = {
    $queryRaw: async (query: TemplateStringsArray | { sql: string }) => {
      const sql = 'sql' in query ? query.sql : query.join('?')
      if (sql.includes('FROM workers')) return [{ id: worker.id }]
      if (sql.includes('FROM users')) return [{ status: 'active', role: 'admin' }]
      if (sql.includes('UTC_TIMESTAMP')) return [{ ts: at }]
      if (sql.includes('FROM files')) return [file]
      if (sql.includes('SKIP LOCKED')) {
        assert.match(sql, /j\.automatic_revoked AS automaticRevoked/)
        return [expired]
      }
      if (sql.includes('FROM ai_jobs') && sql.includes('FOR UPDATE')) return [{ id: job.id }]
      throw new Error('Unexpected query')
    },
    $executeRaw: execute,
    registeredWorker: { findUniqueOrThrow: async () => worker },
    aiJob: { findFirst: async () => job, findUnique: async () => job, update },
  }
  const original = prisma.$transaction
  Reflect.set(prisma, '$transaction', async <T>(run: (value: typeof tx) => Promise<T>) => run(tx))
  onTestFinished(() => { prisma.$transaction = original })

  assert.deepEqual(await actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'release' } }), { status: 'cancelled' })
  assert.deepEqual(await actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'fail', code: 'TEMPORARY', retryable: true } }), { status: 'cancelled' })
  assert.equal(await reapExpiredJobLeases(), 1)
  assert.deepEqual(update.mock.calls.map(call => call[0]), [at, at, expired.leaseExpiresAt].map(availableAt => ({
    where: { id: job.id },
    data: { status: 'cancelled', availableAt, workerId: null, leaseHash: null, leaseExpiresAt: null, frameDigests: Prisma.DbNull, scopeEpoch: null, errorCode: null },
  })))
  await assert.rejects(actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'complete', result: { text: 'result' } } }), { code: 'LEASE_STALE' })
  assert.equal(execute.mock.calls.length, 1) // disallowed video cleanup, but no publication

  const renew = () => actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'renew' } })
  await assert.rejects(renew(), { code: 'LEASE_STALE' })
  job.automaticRevoked = false
  job.startedAt = new Date(at.getTime() - MAX_LEASE_LIFETIME_MS + 1_000)
  const limit = new Date(at.getTime() + 1_000)
  assert.deepEqual(await renew(), { leaseExpiresAt: limit.toISOString() })
  assert.deepEqual(update.mock.calls.at(-1)?.[0], { where: { id: job.id }, data: { leaseExpiresAt: limit } })
  job.startedAt = job.createdAt
  await assert.rejects(renew(), { code: 'LEASE_STALE' })

  const originalSwitch = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  onTestFinished(() => {
    if (originalSwitch === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = originalSwitch
  })
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  file.mimeType = 'video/mp4'
  Object.assign(job, { sourceVersion: resultSourceVersion(file), automaticRevoked: false, videoFaceConsent: true })
  await assert.rejects(actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'renew' } }), { code: 'LEASE_STALE' })
  Object.assign(grant, faceGrant)
  Object.assign(job, { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision, videoFaceConsent: false })
  const complete = () => actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'complete', result: { faces: [] } } })
  await assert.rejects(complete(), { code: 'LEASE_STALE' })
  Object.assign(job, { videoFaceConsent: true, automaticRevoked: true })
  await assert.rejects(complete(), { code: 'LEASE_STALE' })
  job.automaticRevoked = false
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'false'
  await assert.rejects(complete(), { code: 'LEASE_STALE' })
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  await assert.rejects(complete(), { code: 'LEASE_STALE' }) // Face without a profile is never claimable
})

// Opt in with a locally migrated, disposable MySQL 8 database named ai_job_test*.
// Never use the app's ordinary DATABASE_URL for this test.
async function jobsFixture() {
  const [{ prisma }, , , { issueToken, tokenHash }] = await modules
  // Classification completions validate against the pinned taxonomy row;
  // seed the same default v1 the API seeds on cold start.
  const { ensureDefaultTaxonomy } = await import('../../src/modules/ai/taxonomy-repository.js')
  const { syncProfiles } = await import('../../src/modules/ai/profiles.js')
  await ensureDefaultTaxonomy()
  await syncProfiles()
  const pinned = findProfile(faceGrant)!
  const post = await serveJobs()

  async function owner() {
    const id = randomUUID()
    const user = await prisma.user.create({ data: { id, name: 'Synthetic worker owner', email: `${id}@example.invalid`,
      passwordHash: 'unused', role: 'admin' } })
    onTestFinished(async () => { await prisma.user.delete({ where: { id: user.id } }) })
    const account = await prisma.connectedAccount.create({ data: { userId: id,
      provider: 's3', providerAccountId: id, email: user.email, scopes: [] } })
    return { userId: user.id, accountId: account.id }
  }

  async function worker(userId: string, modelId = 'SpecModel') {
    const session = issueToken()
    const row = await prisma.registeredWorker.create({ data: {
      userId, name: 'Synthetic worker', grants: [{ task: 'image.classification', modelId, modelRevision: 'R1' }], maxConcurrency: 1, status: 'active',
      sessionHash: tokenHash(session), sessionExpiresAt: new Date(Date.now() + 60_000),
    } })
    return { session, row }
  }

  async function job(owned: Awaited<ReturnType<typeof owner>>, profile: RegisteredWorker, {
    priority = 10, status = 'active', mimeType = 'image/png',
  } = {}) {
    const file = await prisma.file.create({ data: { userId: owned.userId, connectedAccountId: owned.accountId,
      provider: 's3', providerFileId: randomUUID(), name: 'synthetic.png', mimeType, sizeBytes: 1, status } })
    return prisma.aiJob.create({ data: { userId: profile.userId, fileId: file.id, modelId: '',
      task: 'image.classification', modelRevision: '', priority, taxonomyVersion: 1,
      availableAt: new Date('2000-01-01') } })
  }

  async function allowFace(queued: { id: string; userId: string }) {
    await prisma.aiOwnerProfile.upsert({ where: { userId_profileId: { userId: queued.userId, profileId: pinned.id } },
      create: { userId: queued.userId, profileId: pinned.id }, update: {} })
    await prisma.aiJob.update({ where: { id: queued.id }, data: { ...faceGrant, profileId: pinned.id } })
  }

  async function bind(id: string) {
    await prisma.aiJob.update({ where: { id }, data: { frameDigests: [digest()] } })
  }

  return {
    owner,
    worker,
    job,
    allowFace,
    prisma,
    tokenHash,
    issueToken,
    bind,
    pinned,
    post,
  }
}

describe.skipIf(!testDatabase)('MySQL leases: concurrent claims, ownership, expiry, retries and completion receipts', () => {
  test('canonical face preview: concurrent writes, identity, revocation and expiry', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, job, allowFace, prisma, tokenHash, issueToken } = fixture
    const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
    const { canonicalIdentity, canonicalSourceVersion, getPublishedCanonicalPreview, putCanonicalPreviews, sweepCanonicalPreviews } = await import('../../src/modules/ai/canonical-preview.js')
    const owned = await owner()
    const local = await worker(owned.userId)
    const queued = await job(owned, local.row)
    await allowFace(queued)
    const file = await prisma.file.findUniqueOrThrow({ where: { id: queued.fileId } })
    const leaseHash = tokenHash(issueToken())
    const where = { id: queued.id }
    await prisma.aiJob.update({ where, data: { status: 'leased', workerId: local.row.id,
      sourceVersion: resultSourceVersion(file), scopeEpoch: 0, leaseHash, leaseExpiresAt: new Date(Date.now() + 60_000) } })
    // WHY: The coordinator persists only the receipt for a worker-verified preview.
    const bytes = Buffer.from('synthetic face preview')
    const digest = frameDigest(bytes)
    const receipt = { key: `.9drive-private/processing/${queued.id}/frame-0.webp/${digest}`,
      digest, bytes: bytes.length, mime: 'image/webp' as const }
    const input = { digest, frames: [receipt], fileId: file.id, userId: file.userId, jobId: queued.id,
      leaseHash, sourceVersion: canonicalSourceVersion(file), proof: 'provider-generation' }
    assert.deepEqual(await Promise.all([putCanonicalPreviews(prisma, input), putCanonicalPreviews(prisma, input)]), [true, true])
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), 1)
    assert.deepEqual(await getPublishedCanonicalPreview(prisma, input), receipt)
    assert.equal(await getPublishedCanonicalPreview(prisma, { ...input, userId: randomUUID() }), null)
    const saved = await prisma.aiCanonicalPreview.findFirstOrThrow({ where: { fileId: file.id } })
    assert.equal(saved.sourceVersion, canonicalIdentity(input).sourceVersion)
    assert.notEqual(saved.sourceVersion, canonicalIdentity({ ...input, proof: 'changed' }).sourceVersion)
    assert.equal(saved.objectKey, receipt.key)
    assert.equal(saved.sizeBytes, bytes.length)
    assert.equal(await putCanonicalPreviews(prisma, { ...input, leaseHash: tokenHash(issueToken()) }), false)
    await prisma.aiJob.update({ where, data: { automaticRevoked: true } })
    assert.equal(await putCanonicalPreviews(prisma, input), false)
    await prisma.aiCanonicalPreview.updateMany({ where: { fileId: file.id }, data: { expiresAt: new Date(0) } })
    assert.deepEqual(await getPublishedCanonicalPreview(prisma, input), receipt)
    assert.ok(await sweepCanonicalPreviews(prisma) >= 1)
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), 0)
  }, 30_000)

  test('specific external routing excludes other workers until the rule is removed', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, prisma, job, bind } = fixture
    const owned = await owner()
    const other = await worker(owned.userId)
    const target = await worker(owned.userId, 'TargetModel')
    await prisma.workerPolicy.create({ data: { userId: owned.userId, routing: JSON.stringify({
      'image.classification': { mode: 'specific', workerId: target.row.id },
    }) } })
    const queued = await job(owned, other.row)
    const { actOnLease, claimJob } = await import('../../src/modules/ai/job-service.js')
    const signal = new AbortController().signal
    assert.equal(await claimJob(other.row, signal), null)
    const lease = await claimJob(target.row, signal)
    assert.equal(lease?.id, queued.id)
    assert.equal(lease?.modelId, 'TargetModel')
    assert.ok(lease)
    assert.equal(Object.hasOwn(lease, 'profileDigest'), false)
    await bind(queued.id)
    const result = { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.5 }] }
    const complete = () => actOnLease(target.row, { id: queued.id, rawToken: lease.leaseToken, action: { kind: 'complete', result } })
    assert.deepEqual(await complete(), { status: 'completed' })
    const published = await prisma.aiResult.findUniqueOrThrow({ where: { jobId: queued.id } })
    assert.equal(published.modelId, 'TargetModel')
    assert.deepEqual(published.result, result)
    assert.deepEqual(await complete(), { status: 'completed' })
    assert.equal((await prisma.aiResult.findUniqueOrThrow({ where: { jobId: queued.id } })).id, published.id)
    await prisma.workerPolicy.update({ where: { userId: owned.userId }, data: { routing: '{}' } })
    const next = await job(owned, other.row)
    assert.equal((await claimJob(other.row, signal))?.id, next.id)
  }, 30_000)

  test('label search combines sources on owned images and filters before gallery pagination', async () => {
    const fixture = await jobsFixture()
    const { owner, prisma } = fixture
    const { userId, accountId } = await owner()
    const other = await owner()
    const { searchLabels, galleryLabels } = await import('../../src/modules/ai/label-search.js')
    const { installEvidenceSearch } = await import('../../src/modules/files/search.js')
    // The gallery router also loads the HTTP authentication configuration.
    process.env.FRONTEND_URL ??= 'http://localhost'
    process.env.JWT_ACCESS_SECRET ??= 'test-only'.repeat(4)
    process.env.TOKEN_ENCRYPTION_KEY ??= 'test-only'.repeat(4)
    const { buildGalleryQuery } = await import('../../src/modules/gallery/gallery.routes.js')
    installEvidenceSearch(searchLabels, galleryLabels)
    const file = await prisma.file.create({ data: { userId, connectedAccountId: accountId, provider: 's3',
      providerFileId: randomUUID(), name: 'synthetic.png', mimeType: 'image/png', sizeBytes: 1 } })
    for (const { task, result } of [{ task: 'image.classification', result: { taxonomyVersion: 1,
      labels: [{ label: 'person', score: 0.002, children: [{ label: 'single person', score: 0.001 }] }] } },
    { task: 'image.object_detection', result: { objects: [{ frameIndex: 0, label: 'person', score: 0.8, box: [0, 0, 1, 1] }] } }]) {
      const source = await prisma.aiJob.create({ data: { fileId: file.id, userId, task, status: 'failed', modelId: '', modelRevision: '' } })
      await prisma.aiResult.create({ data: { jobId: source.id, fileId: file.id, userId, task, result,
        modelId: 'fixture', modelRevision: 'v1', sourceVersion: resultSourceVersion(file), completedAt: new Date() } })
    }
    assert.deepEqual((await searchLabels(userId, 'PERSON')).get(file.id), ['image.classification', 'image.object_detection'])
    assert.deepEqual((await searchLabels(userId, 'single')).get(file.id), ['image.classification'])
    assert.equal((await searchLabels(other.userId, 'person')).size, 0)
    assert.equal((await searchLabels(userId, '%')).size, 0)
    const page = () => prisma.$queryRaw<{ id: string }[]>(buildGalleryQuery(userId,
      { q: 'person', kind: 'photo', order: 'desc', limit: 1, tzOffset: 0 }))
    assert.deepEqual((await page()).map(row => row.id), [file.id])
    await prisma.user.update({ where: { id: userId }, data: { role: 'user' } })
    assert.equal((await searchLabels(userId, 'person')).size, 0)
    assert.deepEqual(await page(), [])
  }, 30_000)

  test('People: concurrent scans, stale decisions, reordered slots, empty results and withdrawal', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, prisma, pinned, post, job, allowFace } = fixture
    const owned = await owner()
    const { userId } = owned
    const local = await worker(userId)
    await prisma.registeredWorker.update({ where: { id: local.row.id }, data: { grants: [faceGrant] } })
    const platform = await import('../../src/modules/workers/dispatch.js')
    const { execute } = await import('../../src/modules/ai/people-remote-engine.js')
    let groupingResults = 0
    const grouping = spyOn(platform, 'dispatch').mockImplementation(async options => {
      assert.equal(options.task, 'people.grouping')
      assert.equal(options.userId, userId)
      assert.equal(options.sourceRef, undefined)
      assert.equal('input' in options, false)
      assert.ok(options.check)
      assert.ok(await options.check())
      const result = await execute({ task: options.task, input: '', outputDir: '', params: options.params, signal: options.signal })
      assert.ok(await options.check())
      groupingResults++
      return result
    })
    onTestFinished(() => grouping.mockRestore())
    const { startPeople } = await import('../../src/modules/ai/people-sync.js')
    const { inventory, writer } = await import('../../src/modules/ai/people-repository.js')
    const { readDecisionSet, readAnchors, readResultFaces } = await import('../../src/modules/ai/people-retrieval-rows.js')
    const { withPeoplePolicy } = await import('../../src/modules/ai/people/policy.js')
    const { derivePoints, profileSpace } = await import('../../src/modules/ai/vector/points.js')
    const { reprocessJob } = await import('../../src/modules/ai/admin-job-actions.js')
    const profileId = pinned.id
    const space = profileSpace(pinned)
    const where = { userId }
    const scope = { userId, profileId }
    await prisma.aiVectorPolicy.create({ data: { userId, face: true } })
    await prisma.aiPeopleState.create({ data: { userId, enabled: true } })
    const quality = { size: 1, sharpness: 1, exposure: 1, pose: 1, visibility: 1 }
    const left = { frameIndex: 0, box: [0, 0, 0.4, 0.5], score: 1, vector: faceVector(1), quality }
    const right = { frameIndex: 0, box: [0.6, 0, 1, 0.5], score: 1, vector: faceVector(0, 1), quality }
    const points = new Map<string, Point[]>()
    onTestFinished(async () => { await prisma.aiVectorEntry.deleteMany({ where }) })

    async function publish(jobId: string, { faces, proof }: { faces: typeof left[]; proof: string }) {
      const lease = requiredLease(await post('/claim', local.session))
      assert.equal(lease?.id, jobId)
      await prisma.aiJob.update({ where: { id: jobId }, data: { frameDigests: [digest(proof)] } })
      const response = await post(`/jobs/${jobId}/complete`, local.session, {
        schemaVersion: 4, result: { faces },
      }, lease.leaseToken)
      assert.equal(response.status, 200)
      return prisma.aiResult.findUniqueOrThrow({ where: { jobId } })
    }
    async function index(result: Awaited<ReturnType<typeof publish>>) {
      const current = derivePoints(space, { ...result, profileId })
      points.set(result.id, current)
      await prisma.aiVectorEntry.create({ data: { ...scope, resultId: result.id, collection: space.collection,
        state: 'indexed', sourceUpdatedAt: result.completedAt, points: current.length } })
    }
    async function source(proof: string) {
      const queued = await job(owned, local.row)
      await allowFace(queued)
      return publish(queued.id, { faces: [left, right], proof })
    }
    async function replace(previous: Awaited<ReturnType<typeof publish>>, options: Parameters<typeof publish>[1]) {
      await reprocessJob({ userId, id: previous.jobId, faceConsent: true, expectedResultId: previous.id, confirmReplace: true })
      const next = await publish(previous.jobId, options)
      points.delete(previous.id)
      return next
    }

    const a = await source('a')
    const b = await source('b')
    let duringSearch = async () => {}
    const unused = async (): Promise<never> => { throw new Error('Unexpected vector operation') }
    const config: VectorConfig = { spaces: [space], intervalMs: 91_337, store: {
      async healthy() { return true },
      async search(query) {
        await duringSearch()
        return [...points.values()].flat().filter(point => point.payload.ownerId === query.ownerId &&
          point.payload.profileId === query.space.profileId).map(point => ({
          id: point.id, payload: point.payload,
          score: point.vector.reduce((sum, value, i) => sum + value * query.vector[i], 0),
        })).filter(hit => hit.score >= (query.scoreThreshold ?? -1))
          .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
          .slice(query.offset, query.offset + query.limit)
      },
      inspect: unused, ensure: unused, replace: unused, remove: unused, contains: unused, count: unused,
    } }

    // Drive real scheduler ticks without polling or wall-clock sleeps.
    const scheduled: Array<() => void> = []
    const finished: Array<() => void> = []
    const nativeTimeout = globalThis.setTimeout
    const timer = new Proxy(nativeTimeout, {
      apply(target, receiver, args) {
        const handle = Reflect.apply(target, receiver, args)
        const [callback, delay, ...parameters] = args
        if (delay !== config.intervalMs || typeof callback !== 'function') return handle
        clearTimeout(handle)
        scheduled.push(() => callback(...parameters))
        finished.shift()?.()
        return handle
      },
    })
    spyOn(globalThis, 'setTimeout').mockImplementation(timer)
    async function scan() {
      const done = new Promise<void>(resolve => { finished.push(resolve) })
      const tick = scheduled.shift() ?? (() => startPeople(config))
      tick()
      await done
    }
    const snapshot = () => prisma.$transaction(tx => inventory(tx, { ...scope, config }))
    const revision = async () => (await prisma.aiPeopleState.findUniqueOrThrow({ where })).revision
    const retrieval = async () => ({ userId, space, scopeEpoch: 0, revision: await revision() })

    await Promise.all([scan(), scan()])
    assert.equal(await prisma.aiPeopleSource.count({ where: scope }), 2)
    assert.equal(await prisma.aiCluster.count({ where: scope }), 0)
    await index(a)
    await index(b)
    const original = await snapshot()
    assert.equal(original.active.size, 4)
    assert.equal(original.indexed.size, 4)
    assert.equal((await prisma.aiPeopleScope.findUniqueOrThrow({ where: { userId_profileId: scope } })).cursor, null)
    const beforeEdit = await revision()
    let edited = false
    duringSearch = async () => {
      duringSearch = async () => {}
      await prisma.$transaction(async tx => {
        await writer(tx, { userId, revision: beforeEdit })
        await tx.aiPeopleState.update({ where, data: { revision: { increment: 1 } } })
      })
      edited = true
    }
    await scan()
    assert.ok(edited, 'changed the revision while matcher evidence was being read')
    assert.equal(await revision(), beforeEdit + 1)
    assert.equal(await prisma.aiCluster.count({ where: scope }), 0, 'stale matching decisions did not commit')
    await Promise.all([scan(), scan()])
    assert.equal(await prisma.aiCluster.count({ where: scope }), 2)
    assert.ok(groupingResults > 0, 'metadata was processed by the real grouping engine')
    await scan()
    assert.equal(await prisma.aiCluster.count({ where: scope }), 2)
    const activeScope = await retrieval()
    const core = await withPeoplePolicy(profileId, () => readDecisionSet(activeScope, { identities: 2, observations: 4 }))
    assert.equal(core?.length, 4)
    const [one, two] = await prisma.aiCluster.findMany({ where: scope })
    const example = core?.find(face => face.personId === one.id)
    assert.ok(example)
    await prisma.aiPeopleRejection.create({ data: { ...scope, clusterId: two.id, faceId: example.id } })
    const negatives = await withPeoplePolicy(profileId, () => readAnchors(activeScope, [two.id]))
    assert.deepEqual(negatives.find(face => face.id === example.id)?.rejected, [two.id])
    assert.equal(await withPeoplePolicy(profileId, () => readDecisionSet(activeScope, { identities: 1, observations: 4 })), undefined)

    await prisma.file.update({ where: { id: a.fileId }, data: { deletedAt: new Date() } })
    assert.equal((await snapshot()).active.size, 2, 'trash hides the file before reconciliation')
    await scan()
    assert.equal((await prisma.aiPeopleSource.findUniqueOrThrow({ where: { resultId: a.id } })).available, false)
    await prisma.file.update({ where: { id: a.fileId }, data: { deletedAt: null } })
    await scan()
    await scan()
    assert.equal((await snapshot()).active.size, 4)
    assert.equal(await prisma.aiPeopleRejection.count({ where: scope }), 1)

    const reordered = await replace(a, { faces: [right, left], proof: 'a' })
    const empty = await replace(b, { faces: [], proof: 'b' })
    assert.equal((await snapshot()).active.size, 0, 'old observation IDs never attach to new result slots')
    assert.deepEqual(await readResultFaces(await retrieval(), [a.id, b.id]), [])
    await index(reordered)
    await index(empty)
    await scan()
    const changed = await snapshot()
    assert.equal(changed.active.size, 2)
    for (const id of changed.active) assert.ok(!original.active.has(id) && changed.book.faces[id].personId === null)
    assert.equal(await prisma.aiPeopleSource.count({ where: scope }), 2)
    assert.equal(await prisma.aiPeopleFace.count({ where: { ...scope, resultId: empty.id } }), 0)
    assert.equal(await prisma.aiPeopleRejection.count({ where: scope }), 0)
    const beforeWithdrawal = await retrieval()
    assert.equal((await readResultFaces(beforeWithdrawal, [reordered.id])).length, 2)

    await prisma.aiVectorPolicy.update({ where, data: { face: false } })
    assert.deepEqual(await readResultFaces(beforeWithdrawal, [reordered.id]), [])
    const withdrawn = await replace(empty, { faces: [left], proof: 'b' })
    await index(withdrawn)
    await scan()
    assert.equal(await prisma.aiPeopleSource.count({ where: scope }), 1)
    assert.equal(await prisma.aiPeopleSource.count({ where: { resultId: withdrawn.id } }), 0)
  }, 30_000)

  test('replace preserves failed and identical results and fences curation changes', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, job, allowFace, prisma, post, bind, pinned } = fixture
    const owned = await owner()
    const { userId } = owned
    const a = await worker(userId)
    const pending = await job(owned, a.row)
    await allowFace(pending)
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [faceGrant] } })
    const { deleteJobResult, reprocessJob } = await import('../../src/modules/ai/admin-job-actions.js')
    const where = { jobId: pending.id }
    const published = () => prisma.aiResult.findUniqueOrThrow({ where })
    const claim = async () => {
      const lease = requiredLease(await post('/claim', a.session))
      assert.equal(lease.id, pending.id)
      await bind(pending.id)
      return lease.leaseToken
    }
    const face = { frameIndex: 0, box: [0, 0, 0.4, 0.5], score: 1, vector: faceVector(1), quality: faceQuality }
    const complete = (token: string, faces: unknown[] = [face]) => post(`/jobs/${pending.id}/complete`, a.session, {
      schemaVersion: 4, result: { faces },
    }, token)
    assert.equal((await complete(await claim())).status, 200)
    const old = await published()
    const scope = { userId, profileId: pinned.id }
    await prisma.aiPeopleState.create({ data: { userId, enabled: true } })
    await prisma.aiPeopleScope.create({ data: { ...scope, enabled: true } })
    await prisma.aiPeopleSource.create({ data: { ...scope, resultId: old.id, fileId: pending.fileId, version: old.completedAt } })
    const faceId = 'c'.repeat(64)
    await prisma.aiPeopleFace.create({ data: { ...scope, id: faceId, resultId: old.id, fileId: pending.fileId,
      slot: 0, confirmed: true, evidenceKey: 'fixture', frames: [0] } })
    await prisma.aiPeopleOperation.create({ data: { userId, kind: 'fixture', revision: 0, entry: { faceId } } })
    await prisma.aiVectorEntry.create({ data: { ...scope, resultId: old.id, collection: 'fixture', state: 'indexed', points: 1,
      sourceUpdatedAt: old.completedAt } })
    onTestFinished(async () => { await prisma.aiVectorEntry.deleteMany({ where: { userId } }) })
    const options = { userId, id: pending.id, faceConsent: true, expectedResultId: old.id }
    await assert.rejects(reprocessJob(options), { code: 'AI_REPLACE_CONFIRMATION_REQUIRED' })
    await assert.rejects(reprocessJob({ ...options, expectedResultId: randomUUID(), confirmReplace: true }), { code: 'AI_REPLACEMENT_STALE' })
    const reprocess = () => reprocessJob({ ...options, confirmReplace: true })
    await reprocess()
    const failed = await post(`/jobs/${pending.id}/fail`, a.session, { code: 'INFERENCE_FAILED', retryable: false }, await claim())
    assert.deepEqual(failed.json, { status: 'failed' })
    assert.equal((await published()).id, old.id)
    await reprocess()
    const identical = await claim()
    assert.equal((await complete(identical)).status, 200)
    assert.equal((await complete(identical)).status, 200)
    assert.equal((await published()).id, old.id)
    assert.equal(await prisma.aiPeopleFace.count({ where: { id: faceId } }), 1)
    await reprocess()
    const stale = await claim()
    await prisma.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 } } })
    assert.equal(z.object({ code: z.string() }).parse((await complete(stale, [])).json).code, 'AI_REPLACEMENT_STALE')
    assert.equal((await published()).id, old.id)
    await reprocess()
    const replaced = await claim()
    assert.equal((await complete(replaced, [])).status, 200)
    assert.equal((await complete(replaced, [])).status, 200)
    assert.equal((await complete(replaced)).status, 409)
    assert.notEqual((await published()).id, old.id)
    assert.equal(await prisma.aiPeopleFace.count({ where: { id: faceId } }), 0)
    assert.equal(await prisma.aiPeopleOperation.count({ where: { userId } }), 0)
    assert.equal((await prisma.aiVectorEntry.findUniqueOrThrow({ where: { resultId: old.id } })).state, 'cleanup')
    const live = await published()
    await reprocessJob({ ...options, expectedResultId: live.id })
    const erased = await claim()
    await deleteJobResult(userId, pending.id)
    assert.equal(await prisma.aiResult.count({ where }), 0)
    assert.notEqual((await complete(erased, [])).status, 200)
  }, 30_000)

  test('serializes a worker, excludes ineligible jobs, and prevents double claims across workers', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, job, post, prisma, bind, issueToken, tokenHash } = fixture
    const u = await owner()
    const otherOwner = await owner()
    const [a, b, c] = await Promise.all([worker(u.userId), worker(u.userId), worker(u.userId)])
    const best = await job(u, a.row, { priority: 2 })
    const second = await job(u, a.row, { priority: 3 })
    const third = await job(u, a.row, { priority: 4 })
    // Classification is model-agnostic; the empty queue key binds a concrete grant on claim.
    const open = await job(u, a.row, { priority: 0 })
    await job(u, a.row, { priority: 0, status: 'deleted' })
    await job(u, a.row, { priority: 0, mimeType: 'text/plain' })
    await job(otherOwner, (await worker(otherOwner.userId)).row, { priority: 0 })

    const attempts = await Promise.all(Array.from({ length: 6 }, () => post('/claim', a.session)))
    assert(attempts.every(({ status }) => status === 200))
    const claimed = attempts.flatMap(({ json }) => {
      const { job } = claimResponse.parse(json)
      return job ? [job] : []
    })
    assert.deepEqual(claimed.map(({ id }) => id), [open.id])
    assert.equal(claimed[0].modelId, 'SpecModel')
    assert.equal(claimed[0].task, 'image.classification')
    const lease = claimed[0]
    assert.equal(lease.attempt, 1)
    assert.deepEqual(lease.input, { type: 'image', rendition: 'preview-384', mimeType: 'image/webp' })
    const storedBest = await prisma.aiJob.findUniqueOrThrow({ where: { id: open.id } })
    assert.equal(storedBest.executionModelId, 'SpecModel', 'claim stores the actual worker grant')
    assert.equal(storedBest.executionModelRevision, 'R1')

    const completeOpen = `/jobs/${open.id}/complete`
    const openResult = { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.5 }] }
    assert.equal((await post(completeOpen, a.session, { schemaVersion: 4, result: openResult }, lease.leaseToken)).status, 400)
    await bind(open.id)
    assert.equal((await post(completeOpen, a.session, { schemaVersion: 4, result: openResult }, lease.leaseToken)).status, 200)
    const bestLease = requiredLease(await post('/claim', a.session))
    assert.equal(bestLease.id, best.id)
    assert.equal(bestLease.modelId, 'SpecModel')
    const sessions = [b.session, c.session]
    const competitors = await Promise.all(sessions.map(session => post('/claim', session)))
    assert(competitors.every(({ status }) => status === 200))
    // SKIP LOCKED can skip both rows while the other transaction is sorting
    // candidates. Only a worker that received no lease may try again.
    assert(competitors.some(({ json }) => claimResponse.parse(json).job))
    for (const [i, response] of competitors.entries()) {
      if (!claimResponse.parse(response.json).job) competitors[i] = await post('/claim', sessions[i])
    }
    assert.deepEqual(new Set(competitors.map(({ json }) => claimResponse.parse(json).job?.id)), new Set([second.id, third.id]))
    assert.equal((await post(`/jobs/${best.id}/renew`, b.session, undefined, bestLease.leaseToken)).status, 404)
    const renewed = await post(`/jobs/${best.id}/renew`, a.session, undefined, bestLease.leaseToken)
    assert.equal(renewed.status, 200)
    const { leaseExpiresAt } = leaseSchema.pick({ leaseExpiresAt: true }).parse(renewed.json)
    assert(Date.parse(leaseExpiresAt) >= Date.parse(bestLease.leaseExpiresAt))

    const complete = `/jobs/${best.id}/complete`
    const result = { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.8 }] }
    const body = { result, schemaVersion: 4 }
    await bind(best.id)
    const responses = await Promise.all([post(complete, a.session, body, bestLease.leaseToken),
      post(complete, a.session, body, bestLease.leaseToken)])
    assert.deepEqual(responses, Array.from({ length: 2 }, () => ({ status: 200, json: { status: 'completed' } })))
    assert.equal((await post(complete, a.session, body, issueToken())).status, 409)
    assert.equal((await post(complete, a.session, { ...body, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.9 }] } },
      bestLease.leaseToken)).status, 409)
    const saved = await prisma.aiJob.findUniqueOrThrow({ where: { id: best.id }, include: { published: true } })
    assert.deepEqual(saved.published?.result, result)
    assert.equal(saved.leaseHash, tokenHash(bestLease.leaseToken))
    assert.equal(saved.leaseExpiresAt, null)
  }, 30_000)

  test('a live lease cannot authorize a crossed grant, and permanent deletion removes private results', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, job, allowFace, prisma, post, pinned } = fixture
    const u = await owner()
    const a = await worker(u.userId)
    const pending = await job(u, a.row)
    const grant = faceGrant
    const where = { id: pending.id }
    await allowFace(pending)
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [grant] } })
    const lease = requiredLease(await post('/claim', a.session))
    const path = `/jobs/${pending.id}`
    assert.equal(lease.profileDigest, profileDigest(pinned))
    await prisma.aiJob.update({ where, data: { frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }] } })
    const best = { frameIndex: 0, box: [0.1, 0.2, 0.5, 0.6], score: 0.95 }
    const face = { ...best, vector: faceVector(0.6, -0.8), quality: faceQuality, observations: [best, { ...best, frameIndex: 1, score: 0.8 }] }
    const complete = (faces: unknown[]) => post(`${path}/complete`, a.session, { schemaVersion: 4, result: { faces } }, lease.leaseToken)
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [
      { task: 'image.ocr', modelId: grant.modelId, modelRevision: grant.modelRevision },
      { task: 'image.caption', modelId: grant.modelId, modelRevision: 'Other' },
    ] } })
    assert.equal((await post(`${path}/renew`, a.session, {}, lease.leaseToken)).status, 409)
    assert.equal((await complete([face])).status, 409)
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [grant] } })
    assert.equal((await complete([{ box: face.box, score: 1 }])).status, 400)
    assert.equal((await complete([face])).status, 400)
    await prisma.aiJob.update({ where, data: { frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }, { digest: 'b'.repeat(64), timestampMs: 100 }] } })
    assert.equal((await complete([face])).status, 200)
    assert.equal((await complete([face])).status, 200)
    assert.deepEqual((await prisma.aiResult.findUniqueOrThrow({ where: { jobId: pending.id } })).result, { faces: [face] })
    assert.equal((await complete([{ ...face, vector: faceVector(0.6, 0.8) }])).status, 409)
    await prisma.file.delete({ where: { id: pending.fileId } })
    assert.equal(await prisma.aiJob.count({ where }), 0)
  }, 30_000)

  test('rebinds an expired lease across models, applies backoff and fails the third expiry', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, job, prisma, post } = fixture
    const u = await owner()
    const a = await worker(u.userId)
    const b = await worker(u.userId, 'AlternateModel')
    const pending = await job(u, a.row)
    const where = { id: pending.id }
    await prisma.aiJob.update({ where, data: { modelId: '', modelRevision: '' } })
    const first = requiredLease(await post('/claim', a.session))
    assert.equal(first.id, pending.id)
    assert.equal(first.modelId, 'SpecModel')
    await prisma.aiJob.update({ where, data: { leaseExpiresAt: new Date(Date.now() - 2_000) } })
    // Recovery starts the delay at lease expiry, even when a different worker notices it.
    assert.deepEqual((await post('/claim', b.session)).json, { job: null })
    const recovered = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(recovered.status, 'queued')
    assert.equal(recovered.errorCode, 'LEASE_EXPIRED')
    assert.equal(recovered.leaseHash, null)
    await prisma.aiJob.update({ where, data: { availableAt: new Date('2000-01-01') } })
    const second = requiredLease(await post('/claim', b.session))
    assert.equal(second.attempt, 2)
    assert.equal(second.modelId, 'AlternateModel')
    const rebound = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(rebound.modelId, '')
    assert.equal(rebound.executionModelId, 'AlternateModel')
    assert.notEqual(second.leaseToken, first.leaseToken)
    assert.equal((await post(`/jobs/${pending.id}/complete`, a.session,
      { schemaVersion: 4, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 1 }] } }, first.leaseToken)).status, 404)

    const beforeFailure = Date.now()
    assert.deepEqual((await post(`/jobs/${pending.id}/fail`, b.session,
      { code: 'TEMPORARY', retryable: true }, second.leaseToken)).json, { status: 'queued' })
    const deferred = await prisma.aiJob.findUniqueOrThrow({ where })
    assert(deferred.availableAt.getTime() >= beforeFailure + 9_000)
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
    await prisma.aiJob.update({ where, data: { availableAt: new Date('2000-01-01') } })
    const third = requiredLease(await post('/claim', a.session))
    assert.equal(third.attempt, 3)
    assert.equal(third.modelId, 'SpecModel')
    await prisma.aiJob.update({ where, data: { leaseExpiresAt: new Date('2000-01-01') } })
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
    const failed = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.attempt, 3)
    assert.equal(failed.workerId, null)
    assert.equal(failed.errorCode, 'LEASE_EXPIRED')
  }, 30_000)

  test('long-polls MySQL without a wakeup and releases leases without reporting a failure', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, post, job, prisma } = fixture
    const u = await owner()
    const a = await worker(u.userId)
    const waiting = post('/claim', a.session, { waitSeconds: 3 })
    const pending = await job(u, a.row)
    const lease = requiredLease(await waiting)
    assert.equal(lease.id, pending.id)
    const where = { id: pending.id }
    assert.deepEqual((await post(`/jobs/${pending.id}/cancel`, a.session, {}, lease.leaseToken)).json,
      { status: 'queued' })
    const released = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(released.errorCode, null)
    assert.equal(released.attempt, 1)
    assert.equal(released.leaseHash, null)
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
  }, 30_000)

  test('compression delays without attempts, releases on skip, and fences an already leased job', async () => {
    const fixture = await jobsFixture()
    const { owner, worker, job, prisma, post } = fixture
    const owned = await owner()
    const a = await worker(owned.userId)
    const pending = await job(owned, a.row)
    const file = await prisma.file.findUniqueOrThrow({ where: { id: pending.fileId } })
    const { sourceVersion } = await import('../../src/modules/media/version.js')
    const { delayAi, retireAi } = await import('../../src/modules/ai/compression.js')
    const comp = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
      const row = await tx.compressionJob.create({ data: { fileId: file.id, userId: owned.userId,
        sourceVersion: sourceVersion(file), task: 'image.compress', mode: 'review',
        originalBytes: file.sizeBytes, mimeType: file.mimeType } })
      await delayAi({ tx, userId: owned.userId, fileId: file.id })
      return row
    })
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
    const delayed = await prisma.aiJob.findUniqueOrThrow({ where: { id: pending.id } })
    assert.equal(delayed.attempt, 0)
    assert.ok(delayed.compressionDeadline && delayed.compressionDeadline > new Date())
    await prisma.compressionJob.update({ where: { id: comp.id }, data: { status: 'skipped' } })
    const first = requiredLease(await post('/claim', a.session))
    assert.equal(first.id, pending.id)
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
      await tx.compressionJob.update({ where: { id: comp.id }, data: { status: 'queued' } })
      await delayAi({ tx, userId: owned.userId, fileId: file.id })
    })
    const fenced = await prisma.aiJob.findUniqueOrThrow({ where: { id: pending.id } })
    assert.equal(fenced.status, 'queued')
    assert.equal(fenced.attempt, 0)
    assert.equal(fenced.compressionDeadline?.getTime(), delayed.compressionDeadline?.getTime())
    assert.notEqual((await post(`/jobs/${pending.id}/complete`, a.session,
      { schemaVersion: 4, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 1 }] } }, first.leaseToken)).status, 200)
    await prisma.compressionJob.update({ where: { id: comp.id }, data: { status: 'failed' } })
    assert.equal(requiredLease(await post('/claim', a.session)).id, pending.id)
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
      await retireAi({ tx, userId: owned.userId, fileId: file.id })
    })
    assert.equal(await prisma.aiJob.findUnique({ where: { id: pending.id } }), null)
  }, 30_000)

  test('claim prefilter excludes unhooked current compression but not stale versions', async () => {
    const { owner, worker, job, prisma, post } = await jobsFixture()
    const owned = await owner()
    const { row, session } = await worker(owned.userId)
    const waiting = await job(owned, row, { priority: 0 })
    const ready = await job(owned, row, { priority: 1 })
    const { sourceVersion } = await import('../../src/modules/media/version.js')
    for (const [pending, current] of [[waiting, true], [ready, false]] as const) {
      const file = await prisma.file.update({ where: { id: pending.fileId }, data: {
        providerFileId: 'test/quoted"\\é.webp', mimeType: 'Image/WebP ; version=1', checksum: null,
      } })
      await prisma.compressionJob.create({ data: { fileId: file.id, userId: owned.userId,
        sourceVersion: sourceVersion(current ? file : { ...file, providerFileId: 'previous' }),
        task: 'image.compress', mode: 'review', status: 'review', originalBytes: file.sizeBytes, mimeType: file.mimeType,
      } })
    }
    assert.equal(requiredLease(await post('/claim', session)).id, ready.id)
    const unmodified = await prisma.aiJob.findUniqueOrThrow({ where: { id: waiting.id } })
    assert.equal(unmodified.attempt, 0)
    assert.equal(unmodified.compressionDeadline, null) // The delayed row never reached the locked check.
  }, 30_000)
})

afterEach(() => { mock.restore() })
