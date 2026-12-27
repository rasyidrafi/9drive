import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { faceGrant, faceQuality, faceVector } from './face-fixture.js'
import type { RegisteredWorker } from '@prisma/client'
import express from 'express'

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const testDatabase = process.env.AI_JOB_TEST_DATABASE_URL
if (testDatabase) {
  Object.assign(process.env, { AI_ENABLED: 'true', FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(), TOKEN_ENCRYPTION_KEY: randomUUID() })
  const url = new URL(testDatabase)
  assert.equal(url.protocol, 'mysql:')
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/ai_job_test\w*$/)
  assert.equal(url.search, '', 'Database URL options may override the local connection')
}
// Set the test URL before any Prisma imports; node --test isolates this file.
process.env.DATABASE_URL = testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/ai_job_test'

const modules = Promise.all([
  import('../../src/config/prisma.js'), import('../../src/middleware/error.middleware.js'),
  import('../../src/modules/ai/job.routes.js'), import('../../src/modules/ai/worker-auth.js'),
])

async function serveJobs(t: TestContext) {
  const [, { errorMiddleware }, { jobRouter }] = await modules
  const app = express()
  app.use(express.json())
  app.use('/worker/v2/ai', jobRouter)
  app.post('/worker/v2/ai/register', (_req, res) => { res.sendStatus(204) })
  app.use(errorMiddleware)

  const server = app.listen(0, '127.0.0.1')
  const closed = once(server, 'close')
  t.after(async () => {
    server.close()
    await closed
  })
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return async (path: string, session?: string, body?: unknown, lease?: string) => {
    const headers = new Headers()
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

test('job routes require a session without intercepting unrelated worker routes', async (t) => {
  const post = await serveJobs(t)
  assert.equal((await post('/claim')).status, 401)
  assert.equal((await post('/register')).status, 204)
})

test('claims and completions reject malformed requests before accessing the queue', async (t) => {
  const [{ prisma }, , , { issueToken, tokenHash }] = await modules
  const session = issueToken()
  const find = prisma.registeredWorker.findFirst
  const transaction = prisma.$transaction
  t.after(() => {
    prisma.registeredWorker.findFirst = find
    prisma.$transaction = transaction
  })
  prisma.registeredWorker.findFirst = (async () => ({
    status: 'active', sessionHash: tokenHash(session), sessionExpiresAt: new Date(Date.now() + 60_000),
    user: { status: 'active', role: 'admin' },
  })) as unknown as typeof find
  const post = await serveJobs(t)
  const tx = t.mock.fn(async () => { throw new Error('Unexpected transaction') })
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
  // Flat pre-taxonomy shape is rejected at parse time, before any transaction.
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 2, result: { labels: [{ label: 'Test', score: 0.5 }] } }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 2, result: {
    taxonomyVersion: 1, labels: [{ label: 'person', score: 1 }, { label: 'Person', score: 0 }],
  } }, issueToken())).status, 400)
  assert.equal((await post(`${job}/complete`, session, { schemaVersion: 2, result })).status, 409)
  assert.equal(tx.mock.callCount(), 0)
})

test('claims advertise the rendition for the exact task grant and exclude revoked work', async () => {
  const [{ prisma }] = await modules
  const { claimJob } = await import('../../src/modules/ai/job-service.js')
  const at = new Date()
  const worker = { id: 'worker', userId: 'owner', status: 'active', maxConcurrency: 1,
    sessionHash: 'test-session', sessionExpiresAt: new Date(at.getTime() + 60_000), grants: [] } as unknown as RegisteredWorker
  for (const [task, rendition] of [
    ['image.classification', 'preview-384'], ['image.embedding', 'preview-384'],
    ['image.object_detection', 'preview-384'], ['image.caption', 'preview-384'],
    ['image.ocr', 'preview-1536'], ['face.analysis', 'preview-1536'],
  ]) {
    const grant = task === 'face.analysis' ? faceGrant : { task, modelId: 'test', modelRevision: 'V1' }
    worker.grants = [grant]
    const file = { id: 'file', userId: worker.userId, provider: 's3', connectedAccountId: 'account',
      providerFileId: 'object', checksum: null, sizeBytes: 1n, mimeType: 'image/jpeg' }
    const candidate = { ...file, fileId: file.id, jobId: 'job', task: grant.task, modelId: grant.modelId,
      modelRevision: grant.modelRevision, priority: 10, availableAt: at, createdAt: at, compressionDeadline: null }
    const tx = {
      $queryRaw: async (query: TemplateStringsArray | { sql: string }) => {
        const sql = 'sql' in query ? query.sql : query.join('?')
        if (sql.includes('SELECT id FROM workers')) return [{ id: worker.id }]
        if (sql.includes('FROM users')) return [{ status: 'active', role: 'admin' }]
        if (sql.includes('UTC_TIMESTAMP')) return [{ ts: at }]
        if (sql.includes('FROM ai_jobs') && sql.includes("'leased'")) return []
        if (sql.includes('FROM files')) return [file]
        if (sql.includes("'queued'")) {
          assert.match(sql, /j\.automatic_revoked = FALSE/)
          assert.match(sql, /c\.user_id = j\.user_id AND c\.managed_key = 'cloud'/)
          // Candidate now carries the queue profile so the claim binder can
          // prefer an exact grant and fall back per-task for agnostic tasks.
          return [candidate]
        }
        throw new Error('Unexpected query')
      },
      registeredWorker: { findUniqueOrThrow: async () => worker },
      workerPolicy: { findUnique: async () => null },
      compressionJob: { findMany: async () => [] },
      aiJob: { count: async () => 0, update: async ({ data }: any) => ({ ...grant, id: 'job', attempt: 1, taxonomyVersion: 1,
        executionModelId: data.executionModelId, executionModelRevision: data.executionModelRevision }) },
    }
    const original = prisma.$transaction
    Reflect.set(prisma, '$transaction', async <T>(run: (value: typeof tx) => Promise<T>) => run(tx))
    try {
      const claim = await claimJob(worker, new AbortController().signal)
      assert.deepEqual(claim?.input, { type: 'image', rendition, mimeType: 'image/webp' })
      if (task === 'image.classification') assert.equal(claim?.taxonomyVersion, 1)
      else assert.equal(Object.hasOwn(claim ?? {}, 'taxonomyVersion'), false)
    } finally {
      prisma.$transaction = original
    }
  }
})

test('revoked automatic leases cancel on release, failure or expiry but may still complete', async (t) => {
  const { Prisma } = await import('@prisma/client')
  const [{ prisma }, , , { tokenHash }] = await modules
  const { actOnLease, reapExpiredJobLeases } = await import('../../src/modules/ai/job-service.js')
  const at = new Date()
  const grant = { task: 'image.ocr' as const, modelId: 'test', modelRevision: 'V1' }
  const worker = { id: 'worker', userId: 'owner', status: 'active', grants: [grant],
    sessionHash: 'test-session', sessionExpiresAt: new Date(at.getTime() + 60_000) } as unknown as RegisteredWorker
  const token = 'test-lease'
  const job = { ...grant, id: 'job', userId: worker.userId, workerId: worker.id, fileId: 'file', attempt: 1,
    executionModelId: grant.modelId, executionModelRevision: grant.modelRevision,
    status: 'leased', frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }], automaticRevoked: true, leaseHash: tokenHash(token), leaseExpiresAt: worker.sessionExpiresAt }
  const expired = { ...job, leaseExpiresAt: new Date(at.getTime() - 60_000) }
  const file = { id: job.fileId, mimeType: 'image/png' }
  const update = t.mock.fn(async (_: unknown) => undefined)
  const execute = t.mock.fn(async (_: unknown) => 1)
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
  t.after(() => { prisma.$transaction = original })

  assert.deepEqual(await actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'release' } }), { status: 'cancelled' })
  assert.deepEqual(await actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'fail', code: 'TEMPORARY', retryable: true } }), { status: 'cancelled' })
  assert.equal(await reapExpiredJobLeases(), 1)
  assert.deepEqual(update.mock.calls.map(call => call.arguments[0]), [at, at, expired.leaseExpiresAt].map(availableAt => ({
    where: { id: job.id },
    data: { status: 'cancelled', availableAt, workerId: null, leaseHash: null, leaseExpiresAt: null, frameDigests: Prisma.DbNull, errorCode: null },
  })))
  assert.deepEqual(await actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'complete', result: { task: job.task, json: '{"text":"result"}' } } }), { status: 'completed' })
  assert.equal(execute.mock.callCount(), 2) // disallowed video cleanup + completion

  const originalSwitch = process.env.VIDEO_FACE_ANALYSIS_ENABLED
  t.after(() => {
    if (originalSwitch === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
    else process.env.VIDEO_FACE_ANALYSIS_ENABLED = originalSwitch
  })
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  file.mimeType = 'video/mp4'
  Object.assign(job, { automaticRevoked: false, videoFaceConsent: true })
  await assert.rejects(actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'renew' } }), { code: 'LEASE_STALE' })
  Object.assign(grant, faceGrant)
  Object.assign(job, { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision, videoFaceConsent: false })
  const complete = () => actOnLease(worker, { id: job.id, rawToken: token, action: { kind: 'complete', result: { task: 'face.analysis', json: '{"faces":[]}' } } })
  await assert.rejects(complete(), { code: 'LEASE_STALE' })
  Object.assign(job, { videoFaceConsent: true, automaticRevoked: true })
  await assert.rejects(complete(), { code: 'LEASE_STALE' })
  job.automaticRevoked = false
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'false'
  await assert.rejects(complete(), { code: 'LEASE_STALE' })
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  assert.deepEqual(await complete(), { status: 'completed' })
})

// Opt in with a locally migrated, disposable MySQL 8 database named ai_job_test*.
// Never use the app's ordinary DATABASE_URL for this test.
test('MySQL leases: concurrent claims, ownership, expiry, retries and completion receipts', { skip: !testDatabase }, async (t) => {
  const [{ prisma }, , , { issueToken, tokenHash }] = await modules
  // Classification completions validate against the pinned taxonomy row;
  // seed the same default v1 the API seeds on cold start.
  const { ensureDefaultTaxonomy } = await import('../../src/modules/ai/taxonomy-repository.js')
  await ensureDefaultTaxonomy()
  t.after(() => prisma.$disconnect())
  const post = await serveJobs(t)

  async function owner(ctx: TestContext) {
    const id = randomUUID()
    const user = await prisma.user.create({ data: { id, name: 'Synthetic worker owner', email: `${id}@example.invalid`,
      passwordHash: 'unused', role: 'admin' } })
    ctx.after(async () => { await prisma.user.delete({ where: { id: user.id } }) })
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
    priority = 10, status = 'active', mimeType = 'image/png', modelId = (profile.grants as { modelId: string }[])[0].modelId,
  } = {}) {
    const file = await prisma.file.create({ data: { userId: owned.userId, connectedAccountId: owned.accountId,
      provider: 's3', providerFileId: randomUUID(), name: 'synthetic.png', mimeType, sizeBytes: 1, status } })
    return prisma.aiJob.create({ data: { userId: profile.userId, fileId: file.id, modelId,
      task: 'image.classification', modelRevision: 'R1', priority, taxonomyVersion: 1,
      availableAt: new Date('2000-01-01') } })
  }

  await t.test('canonical face preview: concurrent writes, identity, revocation and expiry', async ctx => {
    const { default: sharp } = await import('sharp')
    const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
    const { canonicalSourceVersion, getCanonicalPreview, putCanonicalPreview, sweepCanonicalPreviews } = await import('../../src/modules/ai/canonical-preview.js')
    const owned = await owner(ctx)
    const local = await worker(owned.userId)
    const queued = await job(owned, local.row)
    const file = await prisma.file.findUniqueOrThrow({ where: { id: queued.fileId } })
    const leaseHash = tokenHash(issueToken())
    const where = { id: queued.id }
    await prisma.aiJob.update({ where, data: { task: 'face.analysis', status: 'leased', workerId: local.row.id,
      leaseHash, leaseExpiresAt: new Date(Date.now() + 60_000) } })
    const bytes = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'blue' } }).webp().toBuffer()
    const input = { bytes, digest: frameDigest(bytes), fileId: file.id, userId: file.userId, jobId: queued.id,
      leaseHash, sourceVersion: canonicalSourceVersion(file), proof: 'provider-generation' }
    assert.deepEqual(await Promise.all([putCanonicalPreview(prisma, input), putCanonicalPreview(prisma, input)]), [true, true])
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), 1)
    assert.deepEqual(await getCanonicalPreview(prisma, input), bytes)
    assert.equal(await getCanonicalPreview(prisma, { ...input, proof: 'changed' }), null)
    assert.equal(await putCanonicalPreview(prisma, { ...input, leaseHash: tokenHash(issueToken()) }), false)
    await prisma.aiJob.update({ where, data: { automaticRevoked: true } })
    assert.equal(await putCanonicalPreview(prisma, input), false)
    await prisma.aiCanonicalPreview.updateMany({ where: { fileId: file.id }, data: { expiresAt: new Date(0) } })
    assert.equal(await getCanonicalPreview(prisma, input), null)
    assert.ok(await sweepCanonicalPreviews(prisma) >= 1)
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), 0)
  })

  await t.test('scheduled cloud routing excludes local claims until the schedule is removed', async ctx => {
    const owned = await owner(ctx)
    const local = await worker(owned.userId)
    const cloud = await worker(owned.userId, 'CloudModel')
    const where = { id: cloud.row.id }
    await prisma.registeredWorker.update({ where, data: { managedKey: 'cloud', cloudConfig: 'opaque' } })
    const queued = await job(owned, local.row)
    const { claimJob } = await import('../../src/modules/ai/job-service.js')
    const signal = new AbortController().signal
    assert.equal(await claimJob(local.row, signal), null)
    const lease = await claimJob(cloud.row, signal)
    assert.equal(lease?.id, queued.id)
    assert.equal(lease?.modelId, 'CloudModel')
    await prisma.registeredWorker.update({ where, data: { status: 'paused', cloudConfig: null, sessionHash: null } })
    const next = await job(owned, local.row)
    assert.equal((await claimJob(local.row, signal))?.id, next.id)
  })

  await t.test('label search combines sources on owned images and filters before gallery pagination', async ctx => {
    const { userId, accountId } = await owner(ctx)
    const other = await owner(ctx)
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
    const job = { fileId: file.id, userId, status: 'completed' as const, taxonomyVersion: 1, modelId: 'fixture', modelRevision: 'v1' }
    await prisma.aiJob.create({ data: { ...job, task: 'image.classification', result: { taxonomyVersion: 1,
      labels: [{ label: 'person', score: 0.002, children: [{ label: 'single person', score: 0.001 }] }] } } })
    await prisma.aiJob.create({ data: { ...job, task: 'image.object_detection', result: {
      objects: [{ frameIndex: 0, label: 'person', score: 0.8, box: [0, 0, 1, 1] }] } } })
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
  })

  await t.test('People: concurrent scans, stale decisions, reordered slots, empty results and withdrawal', async ctx => {
    const { userId, accountId } = await owner(ctx)
    const root = await mkdtemp(join(tmpdir(), 'people-grouping-'))
    process.env.RENDITION_ROOT = root
    process.env.PROCESSING_WORKER_TOKEN = randomUUID() + randomUUID()
    const { processingRouter } = await import('../../src/modules/workers/processing.routes.js')
    const { ProcessingWorkerClient } = await import('../../src/modules/processing-worker/client.js')
    const { runProcessingWorker } = await import('../../src/modules/processing-worker/runner.js')
    const api = express()
    api.use(express.json())
    api.use('/worker/v2/processing', processingRouter)
    const renderer = api.listen(0, '127.0.0.1')
    await once(renderer, 'listening')
    const endpoint = `http://127.0.0.1:${(renderer.address() as AddressInfo).port}/worker/v2/processing`
    const client = new ProcessingWorkerClient(endpoint, process.env.PROCESSING_WORKER_TOKEN)
    const stop = new AbortController()
    const loop = runProcessingWorker(client, { tasks: ['people.grouping'], signal: stop.signal, idlePollMs: 30 })
    ctx.after(async () => {
      stop.abort()
      await loop
      renderer.closeAllConnections()
      renderer.close()
      await rm(root, { recursive: true, force: true })
      delete process.env.RENDITION_ROOT
      delete process.env.PROCESSING_WORKER_TOKEN
    })
    const { syncOwner } = await import('../../src/modules/ai/people-sync.js')
    const { inventory, writer } = await import('../../src/modules/ai/people-repository.js')
    const { parseSpaces, derivePoints } = await import('../../src/modules/ai/vector/points.js')
    const profile = faceGrant
    const spaces = parseSpaces([{ ...profile, dimension: 512 }])
    const space = spaces[0]
    const where = { userId }
    await prisma.aiVectorPolicy.create({ data: { userId, face: true } })
    await prisma.aiPeopleState.create({ data: { userId, enabled: true } })
    const quality = { size: 1, sharpness: 1, exposure: 1, pose: 1, visibility: 1 }
    const left = { frameIndex: 0, box: [0,0,0.4,0.5], score: 1, vector: faceVector(1), quality }
    const right = { frameIndex: 0, box: [0.6,0,1,0.5], score: 1, vector: faceVector(0,1), quality }
    async function source() {
      const file = await prisma.file.create({ data: { userId, connectedAccountId: accountId, provider: 's3',
        providerFileId: randomUUID(), name: 'synthetic.png', mimeType: 'image/png', sizeBytes: 1 } })
      const job = await prisma.aiJob.create({ data: { ...profile, fileId: file.id, userId, status: 'completed',
        taxonomyVersion: 1, result: { faces: [left, right] } } })
      await prisma.aiVectorEntry.create({ data: { userId, jobId: job.id, collection: space.collection, state: 'indexed',
        sourceUpdatedAt: job.updatedAt, points: 2 } })
      ctx.after(async () => { await prisma.aiVectorEntry.deleteMany({ where: { jobId: job.id } }) })
      return job
    }
    const a = await source(), b = await source()
    const hits = [a,b].flatMap(row => derivePoints(space, row).map(p => ({ ...p, score: 1 })))
    let duringSearch = async () => {}
    const unused = async (): Promise<never> => { throw new Error('unexpected vector mutation') }
    const config = { spaces, intervalMs: 1000, store: { async healthy() { return true },
      async search() { await duringSearch(); return hits }, collections: unused, ensure: unused, replace: unused, drop: unused } }
    const scan = () => syncOwner(config, userId)
    const snapshot = () => prisma.$transaction(tx => inventory(tx, { userId, config }))
    const ingest = await Promise.allSettled([scan(), scan()])
    assert.ok(ingest.some(result => result.status === 'fulfilled'))
    assert.equal(await prisma.aiPeopleSource.count({ where }), 2)
    const original = await snapshot()
    assert.equal(original.active.size, 4)
    // Simulate the revision change of a manual edit while the remote search is in flight.
    duringSearch = async () => {
      duringSearch = async () => {}
      await prisma.$transaction(async tx => {
        await writer(tx, { userId, revision: 1 })
        await tx.aiPeopleState.update({ where, data: { revision: { increment: 1 } } })
      })
    }
    await assert.rejects(scan(), /People changed/)
    assert.equal(await prisma.aiPerson.count({ where }), 0)
    await Promise.allSettled([scan(), scan()])
    assert.equal(await prisma.aiPerson.count({ where }), 2)
    await scan()
    assert.equal(await prisma.aiPerson.count({ where }), 2)
    const { readDecisionSet, readAnchors } = await import('../../src/modules/ai/people-retrieval-rows.js')
    const scope = { userId, space }
    const core = await readDecisionSet(scope, { identities: 2, observations: 4 })
    assert.equal(core?.length, 4)
    const [one, two] = await prisma.aiPerson.findMany({ where })
    const example = core?.find(face => face.personId === one.id)
    assert.ok(example)
    await prisma.aiPeopleRejection.create({ data: { userId, personId: two.id, faceId: example.id } })
    const negatives = await readAnchors(scope, [two.id])
    assert.deepEqual(negatives.find(face => face.id === example.id)?.rejected, [two.id])
    assert.equal(await readDecisionSet(scope, { identities: 1, observations: 4 }), undefined)
    await prisma.file.update({ where: { id: a.fileId }, data: { deletedAt: new Date() } })
    await scan()
    assert.equal((await snapshot()).active.size, 2)
    await prisma.file.update({ where: { id: a.fileId }, data: { deletedAt: null } })
    await scan()
    await scan()
    assert.equal((await snapshot()).active.size, 4)
    assert.equal(await prisma.aiPeopleRejection.count({ where }), 1)
    await prisma.aiJob.update({ where: { id: a.id }, data: { result: { faces: [right, left] } } })
    await prisma.aiJob.update({ where: { id: b.id }, data: { result: { faces: [] } } })
    assert.equal((await snapshot()).active.size, 0)
    await scan()
    const changed = await snapshot()
    assert.equal(changed.active.size, 2)
    for (const id of changed.active) assert.ok(!original.active.has(id) && !changed.book.faces[id].personId)
    await prisma.aiVectorPolicy.update({ where, data: { face: false } })
    await prisma.aiJob.update({ where: { id: b.id }, data: { result: { faces: [left] } } })
    await scan()
    assert.equal(await prisma.aiPeopleSource.count({ where }), 1)
  })

  await t.test('serializes a worker, excludes ineligible jobs, and prevents double claims across workers', async (ctx) => {
    const u = await owner(ctx)
    const otherOwner = await owner(ctx)
    const [a, b, c] = await Promise.all([worker(u.userId), worker(u.userId), worker(u.userId)])
    const best = await job(u, a.row, { priority: 2 })
    const second = await job(u, a.row, { priority: 3 })
    const third = await job(u, a.row, { priority: 4 })
    // Classification is model-agnostic: a differently-cased queue profile is
    // still claimable by the same-task worker (and excluded only by the
    // file/status/MIME predicates below), ranked by priority like any row.
    const caseVariant = await job(u, a.row, { priority: 0, modelId: 'specmodel' })
    await job(u, a.row, { priority: 0, status: 'deleted' })
    await job(u, a.row, { priority: 0, mimeType: 'text/plain' })
    await job(otherOwner, a.row, { priority: 0 })

    const attempts = await Promise.all(Array.from({ length: 6 }, () => post('/claim', a.session)))
    assert(attempts.every(({ status }) => status === 200))
    const claimed = attempts.flatMap(({ json }) => json.job ? [json.job] : [])
    assert.deepEqual(claimed.map(({ id }) => id), [caseVariant.id],
      'agnostic claim binds by task, so the priority-0 case-variant row wins first and reports the actual grant')
    assert.equal(claimed[0].modelId, 'SpecModel')
    assert.equal(claimed[0].task, 'image.classification')
    const lease = claimed[0]
    assert.equal(lease.attempt, 1)
    assert.deepEqual(lease.input, { type: 'image', rendition: 'preview-384', mimeType: 'image/webp' })
    const storedBest = await prisma.aiJob.findUniqueOrThrow({ where: { id: caseVariant.id } })
    assert.equal(storedBest.executionModelId, 'SpecModel', 'claim stores the actual worker grant')
    assert.equal(storedBest.executionModelRevision, 'R1')

    // Complete the case-variant lease, then exercise renew/complete on the
    // next claimed row (best) with its own lease.
    const completeVariant = `/jobs/${caseVariant.id}/complete`
    const variantResult = { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.5 }] }
    assert.equal((await post(completeVariant, a.session, { schemaVersion: 2, result: variantResult }, lease.leaseToken)).status, 200)
    const bestLease = (await post('/claim', a.session)).json.job
    assert.equal(bestLease.id, best.id)
    assert.equal(bestLease.modelId, 'SpecModel')
    const sessions = [b.session, c.session]
    const competitors = await Promise.all(sessions.map(session => post('/claim', session)))
    assert(competitors.every(({ status }) => status === 200))
    // SKIP LOCKED can skip both rows while the other transaction is sorting
    // candidates. Only a worker that received no lease may try again.
    assert(competitors.some(({ json }) => json.job))
    for (const [i, response] of competitors.entries()) {
      if (!response.json.job) competitors[i] = await post('/claim', sessions[i])
    }
    assert.deepEqual(new Set(competitors.map(({ json }) => json.job?.id)), new Set([second.id, third.id]))
    assert.equal((await post(`/jobs/${best.id}/renew`, b.session, undefined, bestLease.leaseToken)).status, 404)
    const renewed = await post(`/jobs/${best.id}/renew`, a.session, undefined, bestLease.leaseToken)
    assert.equal(renewed.status, 200)
    assert(Date.parse(renewed.json.leaseExpiresAt) >= Date.parse(bestLease.leaseExpiresAt))

    const complete = `/jobs/${best.id}/complete`
    const result = { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.8 }] }
    const body = { result, schemaVersion: 2 }
    const responses = await Promise.all([post(complete, a.session, body, bestLease.leaseToken),
      post(complete, a.session, body, bestLease.leaseToken)])
    assert.deepEqual(responses, Array.from({ length: 2 }, () => ({ status: 200, json: { status: 'completed' } })))
    assert.equal((await post(complete, a.session, body, issueToken())).status, 409)
    assert.equal((await post(complete, a.session, { ...body, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 0.9 }] } },
      bestLease.leaseToken)).status, 409)
    const saved = await prisma.aiJob.findUniqueOrThrow({ where: { id: best.id } })
    assert.deepEqual(saved.result, result)
    assert.equal(saved.leaseHash, tokenHash(bestLease.leaseToken))
    assert.equal(saved.leaseExpiresAt, null)
  })

  await t.test('a live lease cannot authorize a crossed grant, and permanent deletion removes private results', async ctx => {
    const u = await owner(ctx)
    const a = await worker(u.userId)
    const pending = await job(u, a.row)
    const grant = faceGrant
    const where = { id: pending.id }
    await prisma.aiJob.update({ where, data: grant })
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [grant] } })
    const lease = (await post('/claim', a.session)).json.job
    const path = `/jobs/${pending.id}`
    await prisma.aiJob.update({ where, data: { frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }] } })
    const best = { frameIndex: 0, box: [0.1, 0.2, 0.5, 0.6], score: 0.95 }
    const face = { ...best, vector: faceVector(0.6, -0.8), quality: faceQuality, observations: [best, { ...best, frameIndex: 1, score: 0.8 }] }
    const complete = (faces: unknown[]) => post(`${path}/complete`, a.session, { schemaVersion: 2, result: { faces } }, lease.leaseToken)
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [
      { ...grant, modelId: 'Other' }, { ...grant, modelRevision: 'Other' },
    ] } })
    assert.equal((await post(`${path}/renew`, a.session, {}, lease.leaseToken)).status, 409)
    assert.equal((await complete([face])).status, 409)
    await prisma.registeredWorker.update({ where: { id: a.row.id }, data: { grants: [grant] } })
    assert.equal((await complete([{ box: face.box, score: 1 }])).status, 400)
    assert.equal((await complete([face])).status, 400)
    await prisma.aiJob.update({ where, data: { frameDigests: [{ digest: 'a'.repeat(64), timestampMs: 0 }, { digest: 'b'.repeat(64), timestampMs: 100 }] } })
    assert.equal((await complete([face])).status, 200)
    assert.equal((await complete([face])).status, 200)
    assert.deepEqual((await prisma.aiJob.findUniqueOrThrow({ where })).result, { faces: [face] })
    assert.equal((await complete([{ ...face, vector: faceVector(0.6, 0.8) }])).status, 409)
    await prisma.file.delete({ where: { id: pending.fileId } })
    assert.equal(await prisma.aiJob.count({ where }), 0)
  })

  await t.test('rebinds an expired lease across models, applies backoff and fails the third expiry', async (ctx) => {
    const u = await owner(ctx)
    const a = await worker(u.userId)
    const b = await worker(u.userId, 'AlternateModel')
    const pending = await job(u, a.row)
    const where = { id: pending.id }
    await prisma.aiJob.update({ where, data: { modelId: '', modelRevision: '' } })
    const first = (await post('/claim', a.session)).json.job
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
    const second = (await post('/claim', b.session)).json.job
    assert.equal(second.attempt, 2)
    assert.equal(second.modelId, 'AlternateModel')
    const rebound = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(rebound.modelId, '')
    assert.equal(rebound.executionModelId, 'AlternateModel')
    assert.notEqual(second.leaseToken, first.leaseToken)
    assert.equal((await post(`/jobs/${pending.id}/complete`, a.session,
      { schemaVersion: 2, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 1 }] } }, first.leaseToken)).status, 404)

    const beforeFailure = Date.now()
    assert.deepEqual((await post(`/jobs/${pending.id}/fail`, b.session,
      { code: 'TEMPORARY', retryable: true }, second.leaseToken)).json, { status: 'queued' })
    const deferred = await prisma.aiJob.findUniqueOrThrow({ where })
    assert(deferred.availableAt.getTime() >= beforeFailure + 9_000)
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
    await prisma.aiJob.update({ where, data: { availableAt: new Date('2000-01-01') } })
    const third = (await post('/claim', a.session)).json.job
    assert.equal(third.attempt, 3)
    assert.equal(third.modelId, 'SpecModel')
    await prisma.aiJob.update({ where, data: { leaseExpiresAt: new Date('2000-01-01') } })
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
    const failed = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(failed.status, 'failed')
    assert.equal(failed.attempt, 3)
    assert.equal(failed.workerId, null)
    assert.equal(failed.errorCode, 'LEASE_EXPIRED')
  })

  await t.test('long-polls MySQL without a wakeup and releases leases without reporting a failure', async (ctx) => {
    const u = await owner(ctx)
    const a = await worker(u.userId)
    const waiting = post('/claim', a.session, { waitSeconds: 3 })
    const pending = await job(u, a.row)
    const lease = (await waiting).json.job
    assert.equal(lease.id, pending.id)
    const where = { id: pending.id }
    assert.deepEqual((await post(`/jobs/${pending.id}/cancel`, a.session, {}, lease.leaseToken)).json,
      { status: 'queued' })
    const released = await prisma.aiJob.findUniqueOrThrow({ where })
    assert.equal(released.errorCode, null)
    assert.equal(released.attempt, 1)
    assert.equal(released.leaseHash, null)
    assert.deepEqual((await post('/claim', a.session)).json, { job: null })
  })

  await t.test('compression delays without attempts, releases on skip, and fences an already leased job', async ctx => {
    const owned = await owner(ctx)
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
    const first = (await post('/claim', a.session)).json.job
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
      { schemaVersion: 2, result: { taxonomyVersion: 1, labels: [{ label: 'other', score: 1 }] } }, first.leaseToken)).status, 200)
    await prisma.compressionJob.update({ where: { id: comp.id }, data: { status: 'failed' } })
    assert.equal((await post('/claim', a.session)).json.job?.id, pending.id)
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
      await retireAi({ tx, userId: owned.userId, fileId: file.id })
    })
    assert.equal(await prisma.aiJob.findUnique({ where: { id: pending.id } }), null)
  })
})
