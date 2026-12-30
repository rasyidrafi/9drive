import { directArtifactFixture, readDirectArtifact } from '../direct-artifact-fixture.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { adaptiveTestVectorStore, assertAdaptiveDisposableDatabase, serveAdaptiveWorkerApi } from './adaptive-face-integration-fixture.js'

const testDatabase = process.env.AI_ADAPTIVE_TEST_DATABASE_URL
if (testDatabase) {
  assertAdaptiveDisposableDatabase(testDatabase)
  Object.assign(process.env, {
    AI_ENABLED: 'true', RENDITION_ROOT: await mkdtemp(join(tmpdir(), 'adaptive-control-')),
    FRONTEND_URL: 'http://localhost',
    JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(),
  })
}
// Never inherit DATABASE_URL: this opt-in suite only accepts its dedicated local test URL.
process.env.DATABASE_URL = testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/ai_adaptive_test'

const modules = Promise.all([
  import('../../src/config/prisma.js'),
  import('../../src/modules/ai/profile-catalog.js'),
  import('../../src/modules/ai/profiles.js'),
  import('../../src/modules/ai/worker-auth.js'),
])

beforeAll(async () => {
  const [, { loadProfileCatalog }] = await modules
  await loadProfileCatalog()
})

afterAll(async () => {
  const [{ prisma }] = await modules
  await prisma.$disconnect()
  if (testDatabase) await rm(process.env.RENDITION_ROOT!, { recursive: true, force: true })
})

describe.skipIf(!testDatabase)('adaptive face completion to People canonical crop (disposable MySQL only)', () => {
  test('publishes and replays v2 completion, indexes its isolated vector space, and serves an authorized crop', async () => {
    const [{ prisma }, { findProfile }, { syncProfiles }, { issueToken, tokenHash }] = await modules
    await syncProfiles()
    const profile = findProfile({
      task: 'face.analysis',
      modelId: 'nine-drive/yunet-edgeface-s-gamma',
      modelRevision: 'yunet23mar-edgeface-s-gamma-v2',
    })
    assert.ok(profile)

    const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
    const { getPublishedCanonicalPreview, purgeProfileCanonicalPreviews, sweepCanonicalPreviews } = await import('../../src/modules/ai/canonical-preview.js')
    const { defaultPolicy } = await import('../../src/modules/ai/automation-policy.js')
    const { profileSpace } = await import('../../src/modules/ai/vector/points.js')
    const { createSync } = await import('../../src/modules/ai/vector-sync.js')
    const { lockWorkScope } = await import('../../src/modules/ai/people/scope-work.js')
    const { prepare } = await import('../../src/modules/ai/people-source-work.js')
    const { withPeoplePolicy } = await import('../../src/modules/ai/people/policy.js')
    const { startPeopleProcessor } = await import('./people-engine-dispatch-fixture.js')

    const { store, points } = adaptiveTestVectorStore()
    const space = profileSpace(profile)
    const ownerId = randomUUID()
    const user = await prisma.user.create({ data: {
      id: ownerId,
      name: 'Adaptive face synthetic owner',
      email: `${ownerId}@adaptive-test.invalid`,
      passwordHash: 'unused synthetic test value',
      role: 'admin',
    } })
    onTestFinished(async () => {
      await prisma.aiVectorEntry.deleteMany({ where: { userId: user.id } })
      await prisma.user.delete({ where: { id: user.id } })
    })

    const storage = await directArtifactFixture()
    onTestFinished(() => storage.close())
    const seed = await storage.seed(user.id)
    const source = await sharp(Buffer.concat(Array.from({ length: 12 }, (_, index) =>
      Buffer.alloc(64 * 64 * 3, 10 + 20 * index))), { raw: { width: 64, height: 64 * 12, pageHeight: 64, channels: 3 } })
      .webp({ lossless: true, delay: Array(12).fill(100) }).toBuffer()
    const file = await seed('synthetic-adaptive.webp', source, 'image/webp')
    await prisma.aiOwnerProfile.createMany({ data: [
      { userId: user.id, profileId: profile.id, scopeEpoch: 1 },
    ] })
    await prisma.aiVectorPolicy.create({ data: { userId: user.id, face: true } })
    await prisma.aiPeopleState.create({ data: { userId: user.id, enabled: true } })
    await prisma.aiAutomationPolicy.create({ data: { userId: user.id, consent: true, faceConsent: true,
      tasks: defaultPolicy().tasks.map(row => row.task === 'face.analysis' ? { ...row, profileId: profile.id, enabled: true } : row),
    } })
    await prisma.aiAutomationGrant.create({ data: { userId: user.id, task: profile.task, profileId: profile.id,
      effectiveAfter: new Date('2024-01-01T00:00:00Z') } })

    const session = issueToken()
    const worker = await prisma.registeredWorker.create({ data: {
      userId: user.id,
      name: 'Synthetic adaptive face worker',
      grants: [{ task: profile.task, modelId: profile.modelId, modelRevision: profile.modelRevision }],
      maxConcurrency: 1,
      status: 'active',
      sessionHash: tokenHash(session),
      sessionExpiresAt: new Date(Date.now() + 60_000),
    } })
    const queued = await prisma.aiJob.create({ data: {
      userId: user.id,
      fileId: file.id,
      task: profile.task,
      modelId: profile.modelId,
      modelRevision: profile.modelRevision,
      profileId: profile.id,
      availableAt: new Date('2000-01-01T00:00:00.000Z'),
    } })

    const api = await serveAdaptiveWorkerApi()
    const processor = await startPeopleProcessor(api.origin, user.id)
    onTestFinished(async () => { try { await processor.close() } finally { await api.close() } })
    const claim = await api.post('/claim', { session, body: {} })
    assert.equal(claim.status, 200)
    let lease = (claim.json as { job: { id: string; leaseToken: string } | null }).job
    assert.ok(lease)
    assert.equal(lease.id, queued.id)

    const engineTasks = processor.executed
    const originalReads = () => storage.operations.filter(op => op.key === file.providerFileId && op.method === 'GET').length
    const leaseToken = lease.leaseToken
    const [frames, overlapping] = await Promise.all([api.input(queued.id, session, leaseToken), api.input(queued.id, session, leaseToken)])
    assert.deepEqual(overlapping, frames)
    assert.deepEqual(engineTasks, ['ai.preview'], 'overlapping first requests dispatch a single renderer')
    const manifest = frames.map((bytes, index) => ({ digest: frameDigest(bytes), timestampMs: index * 100 }))
    const tomorrow = new Date(Date.now() + 2 * 86_400_000)
    const orphan = await prisma.aiCanonicalPreview.create({ data: {
      userId: user.id, fileId: file.id, sourceVersion: 'a'.repeat(64), digest: 'b'.repeat(64),
      objectKey: '.9drive-private/unused/' + randomUUID(), sizeBytes: frames[0]!.length, expiresAt: new Date(0),
    } })
    const retry = await api.post(`/jobs/${queued.id}/fail`, { session, lease: lease.leaseToken, body: { code: 'TEMPORARY', retryable: true } })
    assert.equal(retry.status, 200)
    assert.deepEqual(retry.json, { status: 'queued' })
    await prisma.aiCanonicalPreview.updateMany({ where: { userId: user.id, fileId: file.id }, data: { expiresAt: new Date(0) } })
    await sweepCanonicalPreviews(prisma, { now: tomorrow })
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { id: orphan.id } }), 0)
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), frames.length)
    await prisma.aiJob.update({ where: { id: queued.id }, data: { availableAt: new Date(0) } })
    const reclaimed = await api.post('/claim', { session, body: {} })
    assert.equal(reclaimed.status, 200)
    lease = (reclaimed.json as { job: { id: string; leaseToken: string } | null }).job
    assert.ok(lease && lease.id === queued.id)
    assert.notEqual(lease.leaseToken, leaseToken)
    assert.equal(originalReads(), 1)
    assert.deepEqual(await api.input(queued.id, session, lease.leaseToken), frames)
    assert.deepEqual(engineTasks, ['ai.preview'], 'staged frames survive cleanup between attempts')
    assert.equal(originalReads(), 1, 'retry downloads only signed previews')
    const failed = await api.post(`/jobs/${queued.id}/fail`, { session, lease: lease.leaseToken, body: { code: 'INFERENCE_FAILED', retryable: false } })
    assert.equal(failed.status, 200)
    assert.deepEqual(failed.json, { status: 'failed' })
    await sweepCanonicalPreviews(prisma, { now: tomorrow })
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), frames.length)
    const { retryJob } = await import('../../src/modules/ai/admin-job-actions.js')
    assert.deepEqual(await retryJob({ userId: user.id, id: queued.id, faceConsent: true }), { queued: 1 })
    const explicitlyRetried = await api.post('/claim', { session, body: {} })
    assert.equal(explicitlyRetried.status, 200)
    lease = (explicitlyRetried.json as { job: { id: string; leaseToken: string } | null }).job
    assert.ok(lease && lease.id === queued.id)
    assert.deepEqual(await api.input(queued.id, session, lease.leaseToken), frames)
    assert.deepEqual(engineTasks, ['ai.preview'], 'explicit Retry reuses the same canvas after terminal failure')
    assert.equal(originalReads(), 1)
    engineTasks.length = 0

    const observationBox = [0.1, 0.1, 0.9, 0.9]
    const observations = manifest.map((_, frameIndex) => ({
      frameIndex,
      box: observationBox,
      score: frameIndex === 11 ? 0.95 : 0.8,
    }))
    const completion = {
      schemaVersion: 4,
      result: { faces: [{
        frameIndex: 11,
        box: observationBox,
        score: 0.95,
        vector: [1, ...Array<number>(511).fill(0)],
        quality: { size: 0.9, sharpness: 0.9, exposure: 0.9, pose: 0.9, visibility: 0.9 },
        observations,
      }] },
    }
    const deniedSession = issueToken()
    const deniedWorker = await prisma.registeredWorker.create({ data: {
      userId: user.id,
      name: 'Unassigned synthetic worker',
      grants: [{ task: profile.task, modelId: profile.modelId, modelRevision: profile.modelRevision }],
      maxConcurrency: 1,
      status: 'active',
      sessionHash: tokenHash(deniedSession),
      sessionExpiresAt: new Date(Date.now() + 60_000),
    } })
    assert.ok(deniedWorker.id !== worker.id)
    const completePath = `/jobs/${queued.id}/complete`
    assert.equal((await api.post(completePath, { body: completion, lease: lease.leaseToken })).status, 401)
    assert.equal((await api.post(completePath, { session: deniedSession, body: completion, lease: lease.leaseToken })).status, 404)
    assert.equal(await prisma.aiResult.count({ where: { jobId: queued.id } }), 0)

    const completed = await api.post(completePath, { session, body: completion, lease: lease.leaseToken })
    assert.equal(completed.status, 200)
    const result = await prisma.aiResult.findUniqueOrThrow({ where: { jobId: queued.id } })
    assert.equal(result.profileId, profile.id)
    assert.deepEqual(result.frameDigests, manifest)
    const replay = await api.post(completePath, { session, body: completion, lease: lease.leaseToken })
    assert.equal(replay.status, 200)
    assert.equal((await prisma.aiResult.findUniqueOrThrow({ where: { jobId: queued.id } })).id, result.id)
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), 12)

    const vectorSync = createSync({ spaces: [space], store, intervalMs: 10_000 })
    await vectorSync()
    const checkpoint = await prisma.aiVectorEntry.findUniqueOrThrow({ where: { resultId: result.id } })
    assert.equal(checkpoint.state, 'indexed')
    assert.equal(checkpoint.profileId, profile.id)
    assert.equal(checkpoint.points, 1)
    assert.equal(points.size, 1)
    assert.deepEqual([...points.values()].map(point => [point.payload.ownerId, point.payload.profileId, point.payload.resultId]), [
      [user.id, profile.id, result.id],
    ])

    const snapshot = { userId: user.id, profileId: profile.id, scopeEpoch: 1, revision: 0 }
    await prisma.$transaction(tx => lockWorkScope(tx, { ...snapshot, createMissing: true }))
    assert.equal(await withPeoplePolicy(profile.id, () => prepare({ ...snapshot, space })), true)
    const face = await prisma.aiPeopleFace.findFirstOrThrow({ where: { userId: user.id, profileId: profile.id, resultId: result.id } })
    assert.equal(face.sampleIndex, -1)
    assert.equal(face.resultId, result.id)
    assert.deepEqual(face.frames, Array.from({ length: 12 }, (_, index) => index))

    const preview = await getPublishedCanonicalPreview(prisma, {
      userId: user.id, fileId: file.id, digest: manifest[11]!.digest,
    })
    assert.ok(preview)
    assert.equal(preview.digest, manifest[11]!.digest)
    assert.deepEqual(storage.objects.get(preview.key)?.body, frames[11])
    const retiredId = 'f'.repeat(64)
    const retiredRevision = 'synthetic-retired'
    await prisma.$transaction(async tx => {
      await tx.aiProfile.create({ data: { id: retiredId, task: profile.task, modelId: profile.modelId,
        modelRevision: retiredRevision, spec: {}, specDigest: retiredId, retiredAt: new Date() } })
      await tx.aiOwnerProfile.create({ data: { userId: user.id, profileId: retiredId, disposition: 'erasing' } })
      const oldOnly = await tx.aiCanonicalPreview.create({ data: { userId: user.id, fileId: file.id,
        sourceVersion: retiredId, digest: 'c'.repeat(64), objectKey: '.9drive-private/unused/' + randomUUID(), sizeBytes: frames[0]!.length, expiresAt: tomorrow } })
      const oldJob = await tx.aiJob.create({ data: { userId: user.id, fileId: file.id, profileId: retiredId, task: profile.task,
        modelId: profile.modelId, modelRevision: retiredRevision, status: 'cancelled' } })
      assert.equal(await purgeProfileCanonicalPreviews(tx, { userId: user.id, profileId: retiredId }), 1)
      assert.equal(await tx.aiCanonicalPreview.count({ where: { id: oldOnly.id } }), 0)
      assert.equal(await tx.aiCanonicalPreview.count({ where: { userId: user.id, fileId: file.id } }), frames.length)
      await tx.aiJob.delete({ where: { id: oldJob.id } })
      await tx.aiOwnerProfile.deleteMany({ where: { userId: user.id, profileId: retiredId } })
      await tx.aiProfile.delete({ where: { id: retiredId } })
    })
    await sweepCanonicalPreviews(prisma, { now: tomorrow })
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), frames.length)
    assert.equal(originalReads(), 1)
    const thumbnails = await import('../../src/modules/ai/people-thumbnail-cache.js')
    const crop = await thumbnails.peopleThumbnailCache.getForFace({ userId: user.id, faceId: face.id, frameIndex: 11 })
    assert.ok(crop)
    const cropBytes = await readDirectArtifact(crop)
    const cropMetadata = await sharp(cropBytes).metadata()
    assert.equal(cropMetadata.format, 'webp')
    assert.ok((cropMetadata.width ?? Infinity) <= 256 && (cropMetadata.height ?? Infinity) <= 256)
    assert.deepEqual(engineTasks, ['people.thumbnail'])
    assert.equal(originalReads(), 1, 'crop reads only the verified bounded preview')
    const cached = await thumbnails.peopleThumbnailCache.getForFace({ userId: user.id, faceId: face.id })
    assert.ok(cached)
    const cachedCropBytes = await readDirectArtifact(cached)
    assert.deepEqual(cachedCropBytes, cropBytes)
    assert.deepEqual(engineTasks, ['people.thumbnail'])

    const { resolvePeopleCovers } = await import('../../src/modules/ai/people-thumbnail-batch.js')
    const { ReplicaDisk } = await import('../../src/modules/thumbnail-replicas/disk.js')
    const { installReplicaDisk } = await import('../../src/modules/thumbnail-replicas/service.js')
    const { peopleRouter } = await import('../../src/modules/ai/people.routes.js')
    const { errorMiddleware } = await import('../../src/middleware/error.middleware.js')
    const { signAccessToken } = await import('../../src/utils/jwt.js')
    const { default: express } = await import('express')
    const browserSession = await prisma.userSession.create({ data: {
      userId: user.id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000),
    } })
    const scope = { userId: user.id, sessionId: browserSession.id }
    const target = { userId: user.id, kind: 'people' as const, id: face.id, ignored: false }
    const resolveCovers = () => prisma.$transaction(tx => resolvePeopleCovers({ db: tx, scope, targets: [target] }),
      { isolationLevel: 'RepeatableRead' })
    const [cover] = await resolveCovers()
    assert.ok(cover, 'published face crop resolves with its private proof')
    assert.equal(cover.task, 'people.thumbnail')
    assert.notEqual(cover.artifact.receipt.key, file.providerFileId)
    assert.match(cover.artifact.receipt.key, /^\.9drive-private\/processing\/[^/]+\/thumbnail\.webp\//)
    assert.equal(cover.artifact.receipt.bytes, cachedCropBytes.length)
    assert.deepEqual(storage.objects.get(cover.artifact.receipt.key)?.body, cachedCropBytes)
    const replicaRoot = await mkdtemp(join(tmpdir(), 'adaptive-people-replica-'))
    onTestFinished(() => rm(replicaRoot, { recursive: true, force: true }))
    const disk = await ReplicaDisk.create({ root: replicaRoot, kind: 'people', budget: { bytes: 1024 * 1024, floor: 0 } })
    assert.equal(await disk.put({ cover, bytes: cachedCropBytes, current: async () => (await resolveCovers())[0]?.revision === cover.revision }), true)
    const uninstallReplica = installReplicaDisk(disk, { read: true, write: false })
    onTestFinished(uninstallReplica)

    const app = express().use(express.json()).use('/system/ai/people', peopleRouter({} as never)).use(errorMiddleware)
    const browserServer = app.listen(0, '127.0.0.1')
    onTestFinished(async () => {
      browserServer.closeAllConnections()
      await new Promise<void>((resolve, reject) => browserServer.close(error => error ? reject(error) : resolve()))
    })
    await new Promise<void>(resolve => browserServer.once('listening', resolve))
    const address = browserServer.address()
    assert.ok(address && typeof address !== 'string')
    const base = `http://127.0.0.1:${address.port}/system/ai/people`
    const headers = { Authorization: 'Bearer ' + signAccessToken({ sub: user.id, sid: browserSession.id }), 'Content-Type': 'application/json' }
    const post = (path: string, items: unknown[]) => fetch(base + path, { method: 'POST', headers, body: JSON.stringify({ items }) })
    const providerOperations = storage.operations.length
    const tasksBeforeLocal = [...engineTasks]
    const item = { id: face.id, ignored: false }
    const grantResponse = await post('/faces/thumbnails', [item])
    assert.equal(grantResponse.status, 200)
    const grants = await grantResponse.json() as { items: { state: string; local?: boolean; revision?: string; bytes?: number; digest?: string }[] }
    assert.deepEqual(grants.items, [{ ...item, state: 'ready', local: true, revision: cover.revision,
      bytes: cover.artifact.receipt.bytes, digest: cover.artifact.receipt.digest }])
    const byteRequest = { ...item, revision: cover.revision }
    const byteResponse = await post('/faces/thumbnail-bytes', [byteRequest])
    assert.equal(byteResponse.status, 200)
    const replicaBytes = Buffer.from(await byteResponse.arrayBuffer())
    assert.equal(replicaBytes.readUInt32BE(0), cachedCropBytes.length)
    assert.deepEqual(replicaBytes.subarray(4), cachedCropBytes)
    const individual = await fetch(`${base}/faces/${face.id}/thumbnail`, { headers })
    assert.equal(individual.status, 200)
    assert.deepEqual(Buffer.from(await individual.arrayBuffer()), cachedCropBytes)
    assert.equal(storage.operations.length, providerOperations, 'local reads perform no provider operations')
    assert.equal(originalReads(), 1, 'local reads never access the original')
    assert.deepEqual(engineTasks, tasksBeforeLocal, 'local reads dispatch no processing')

    await prisma.aiPeopleState.update({ where: { userId: user.id }, data: { enabled: false } })
    assert.equal((await resolveCovers())[0], undefined)
    const deniedResponse = await post('/faces/thumbnails', [item])
    assert.equal(deniedResponse.status, 200)
    assert.deepEqual(await deniedResponse.json(), { items: [{ ...item, state: 'denied' }] })
    const deniedBytesResponse = await post('/faces/thumbnail-bytes', [byteRequest])
    assert.equal(deniedBytesResponse.status, 200)
    const deniedBytes = Buffer.from(await deniedBytesResponse.arrayBuffer())
    assert.equal(deniedBytes.length, 4)
    assert.equal(deniedBytes.readUInt32BE(0), 0)
    assert.equal((await fetch(`${base}/faces/${face.id}/thumbnail`, { headers })).status, 404)
    assert.equal(storage.operations.length, providerOperations, 'disabled People never contacts the provider')
    assert.deepEqual(engineTasks, tasksBeforeLocal, 'disabled People never dispatches processing')
    await prisma.aiPeopleState.update({ where: { userId: user.id }, data: { enabled: true } })

    const foreignUserId = randomUUID()
    await prisma.user.create({ data: {
      id: foreignUserId,
      name: 'Other synthetic owner',
      email: `${foreignUserId}@adaptive-test.invalid`,
      passwordHash: 'unused synthetic test value',
      role: 'admin',
    } })
    onTestFinished(() => prisma.user.delete({ where: { id: foreignUserId } }))
    await assert.rejects(thumbnails.peopleThumbnailCache.getForFace({ userId: foreignUserId, faceId: face.id }), { code: 'PEOPLE_NOT_FOUND' })
    await prisma.aiResult.delete({ where: { id: result.id } })
    await sweepCanonicalPreviews(prisma, { now: tomorrow })
    assert.equal(await prisma.aiCanonicalPreview.count({ where: { fileId: file.id } }), 0)
  }, 45_000)
})
