import { afterAll, beforeAll, describe, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import sharp from 'sharp'
import { adaptiveTestVectorStore, assertAdaptiveDisposableDatabase, serveAdaptiveWorkerApi } from './adaptive-face-integration-fixture.js'

const testDatabase = process.env.AI_ADAPTIVE_TEST_DATABASE_URL
if (testDatabase) {
  assertAdaptiveDisposableDatabase(testDatabase)
  Object.assign(process.env, {
    AI_ENABLED: 'true',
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

    const { encryptText } = await import('../../src/utils/crypto.js')
    const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
    const { getPublishedCanonicalPreview, purgeProfileCanonicalPreviews, sweepCanonicalPreviews } = await import('../../src/modules/ai/canonical-preview.js')
    const { defaultPolicy } = await import('../../src/modules/ai/automation-policy.js')
    const { profileSpace } = await import('../../src/modules/ai/vector/points.js')
    const { createSync } = await import('../../src/modules/ai/vector-sync.js')
    const { lockWorkScope } = await import('../../src/modules/ai/people/scope-work.js')
    const { prepare } = await import('../../src/modules/ai/people-source-work.js')
    const { withPeoplePolicy } = await import('../../src/modules/ai/people/policy.js')
    const { installPeopleEngineDispatch } = await import('./people-engine-dispatch-fixture.js')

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

    const account = await prisma.connectedAccount.create({ data: {
      userId: user.id,
      provider: 's3',
      providerAccountId: randomUUID(),
      email: user.email,
      scopes: [],
      status: 'connected',
    } })
    const encrypted = encryptText('synthetic-only-test-credential')
    await prisma.s3StorageConfig.create({ data: {
      userId: user.id,
      connectedAccountId: account.id,
      name: 'Disposable adaptive test bucket',
      bucket: 'adaptive-test-only',
      region: 'us-east-1',
      accessKeyIdEncrypted: encrypted,
      secretAccessKeyEncrypted: encrypted,
    } })
    const source = await sharp(Buffer.concat(Array.from({ length: 12 }, (_, index) =>
      Buffer.alloc(64 * 64 * 3, 10 + 20 * index))), { raw: { width: 64, height: 64 * 12, pageHeight: 64, channels: 3 } })
      .webp({ lossless: true, delay: Array(12).fill(100) }).toBuffer()
    const file = await prisma.file.create({ data: {
      userId: user.id,
      connectedAccountId: account.id,
      provider: 's3',
      providerFileId: randomUUID(),
      name: 'synthetic-adaptive.webp',
      mimeType: 'image/webp',
      sizeBytes: source.length,
      uploadedAt: new Date('2024-01-02T00:00:00Z'),
      status: 'active',
    } })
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
    onTestFinished(() => api.close())
    const claim = await api.post('/claim', { session, body: {} })
    assert.equal(claim.status, 200)
    let lease = (claim.json as { job: { id: string; leaseToken: string } | null }).job
    assert.ok(lease)
    assert.equal(lease.id, queued.id)

    // S3 calls are replaced at the SDK boundary; the test never reaches a provider.
    const { S3Client, HeadObjectCommand, GetObjectCommand } = await import('@aws-sdk/client-s3')
    const s3 = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
      if (command instanceof GetObjectCommand) return { $metadata: { httpStatusCode: 200 }, Body: Uint8Array.from(source) } as never
      assert.ok(command instanceof HeadObjectCommand)
      return { $metadata: { httpStatusCode: 200 }, ETag: '"adaptive-synthetic-etag"', ContentLength: Number(file.sizeBytes) } as never
    })
    onTestFinished(() => s3.mockRestore())
    const engineTasks: string[] = []
    const dispatch = await installPeopleEngineDispatch(task => engineTasks.push(task))
    onTestFinished(() => dispatch.mockRestore())
    const leaseToken = lease.leaseToken
    const [frames, overlapping] = await Promise.all([api.input(queued.id, session, leaseToken), api.input(queued.id, session, leaseToken)])
    assert.deepEqual(overlapping, frames)
    assert.deepEqual(engineTasks, ['ai.preview'], 'overlapping first requests dispatch a single renderer')
    const manifest = frames.map((bytes, index) => ({ digest: frameDigest(bytes), timestampMs: index * 100 }))
    const tomorrow = new Date(Date.now() + 2 * 86_400_000)
    const orphan = await prisma.aiCanonicalPreview.create({ data: {
      userId: user.id, fileId: file.id, sourceVersion: 'a'.repeat(64), digest: 'b'.repeat(64),
      bytes: frames[0]!, sizeBytes: frames[0]!.length, expiresAt: new Date(0),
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
    s3.mockClear()
    assert.deepEqual(await api.input(queued.id, session, lease.leaseToken), frames)
    assert.deepEqual(engineTasks, ['ai.preview'], 'staged frames survive cleanup between attempts')
    assert.equal(s3.mock.calls.length, 0, 'retry never accesses the provider or its validators')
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
    assert.equal(s3.mock.calls.length, 0)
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
    assert.deepEqual(preview, frames[11])
    const retiredId = 'f'.repeat(64)
    const retiredRevision = 'synthetic-retired'
    await prisma.$transaction(async tx => {
      await tx.aiProfile.create({ data: { id: retiredId, task: profile.task, modelId: profile.modelId,
        modelRevision: retiredRevision, spec: {}, specDigest: retiredId, retiredAt: new Date() } })
      await tx.aiOwnerProfile.create({ data: { userId: user.id, profileId: retiredId, disposition: 'erasing' } })
      const oldOnly = await tx.aiCanonicalPreview.create({ data: { userId: user.id, fileId: file.id,
        sourceVersion: retiredId, digest: 'c'.repeat(64), bytes: frames[0]!, sizeBytes: frames[0]!.length, expiresAt: tomorrow } })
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
    s3.mockClear()
    const thumbnails = await import('../../src/modules/ai/people-thumbnail-cache.js')
    const crop = await thumbnails.peopleThumbnailCache.getForFace({ userId: user.id, faceId: face.id, frameIndex: 11 })
    const cropMetadata = await sharp(crop).metadata()
    assert.equal(cropMetadata.format, 'webp')
    assert.ok((cropMetadata.width ?? Infinity) <= 256 && (cropMetadata.height ?? Infinity) <= 256)
    assert.deepEqual(engineTasks, ['people.thumbnail'])
    assert.equal(s3.mock.calls.length, 0, 'crop consumes retained bytes without fetching or decoding the source again')
    assert.deepEqual(await thumbnails.peopleThumbnailCache.getReadyForFace({ userId: user.id, faceId: face.id }), crop)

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
