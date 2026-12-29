import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { faceGrant, faceProfileId, faceQuality, faceVector } from './face-fixture.js'
import type { Prisma, RegisteredWorker } from '@prisma/client'

process.env.DATABASE_URL = 'mysql://unused:unused@127.0.0.1:1/ai_compression_test'

const { compressionDelay, delayMilliseconds, delayAi, retireAi } = require('../../src/modules/ai/compression.js') as typeof import('../../src/modules/ai/compression.js')
const { sourceVersion } = require('../../src/modules/media/version.js') as typeof import('../../src/modules/media/version.js')
const { defaultPolicy } = require('../../src/modules/ai/automation-policy.js') as typeof import('../../src/modules/ai/automation-policy.js')
const { loadProfileCatalog, profileId } = require('../../src/modules/ai/profile-catalog.js') as typeof import('../../src/modules/ai/profile-catalog.js')
const { DEFAULT_TAXONOMY_V1 } = require('../../src/modules/ai/taxonomy/seed.js') as typeof import('../../src/modules/ai/taxonomy/seed.js')
const at = new Date('2026-01-01T00:00:00Z')
const file = { id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account', providerFileId: 'object',
  checksum: 'checksum', sizeBytes: 123n, mimeType: 'image/jpeg', compressedVersion: null }
const compression = { fileId: file.id, userId: file.userId, sourceVersion: sourceVersion(file), status: 'queued', createdAt: at }
const job = { createdAt: at, compressionDeadline: null }
const later = (milliseconds: number) => new Date(at.getTime() + milliseconds)
beforeAll(loadProfileCatalog)

test('delay is version and owner scoped, bounded, and released on terminal statuses', () => {
  assert.equal(delayMilliseconds('image/jpeg'), 5 * 60_000)
  assert.equal(delayMilliseconds('image/gif'), 10 * 60_000)
  assert.equal(delayMilliseconds('video/mp4'), 30 * 60_000)
  for (const status of ['queued', 'leased', 'validating', 'review']) {
    const result = compressionDelay({ file, compressions: [{ ...compression, status }], job, now: at })
    assert.equal(result?.deadline.getTime(), later(300_000).getTime())
    assert.equal(result?.reason, status === 'review' ? 'review' : 'compression')
    assert.equal(compressionDelay({ file, compressions: [{ ...compression, status }], job, now: later(300_000) }), null)
  }
  for (const status of ['waiting', 'failed', 'skipped', 'discarded', 'expired', 'completed']) {
    assert.equal(compressionDelay({ file, compressions: [{ ...compression, status }], job, now: at }), null)
  }
  assert.equal(compressionDelay({ file: { ...file, providerFileId: 'replacement' }, compressions: [compression], job, now: at }), null)
  assert.equal(compressionDelay({ file, compressions: [{ ...compression, userId: 'other' }], job, now: at }), null)
  const deadline = later(42_000)
  const waiting = { file, compressions: [{ ...compression, createdAt: later(100_000) }], job: { ...job, compressionDeadline: deadline } }
  assert.equal(compressionDelay({ ...waiting, now: at })?.deadline, deadline)
  assert.equal(compressionDelay({ ...waiting, now: later(42_000) }), null)
})

test('enqueue hook stamps only a matching version and preserves an earlier deadline', async () => {
  const writes: unknown[] = []
  const tx = {
    compressionJob: { findMany: async () => [compression] },
    file: { findFirst: async () => file },
    $queryRaw: async () => [{ ts: at }],
    aiJob: { updateMany: async (args: unknown) => { writes.push(args) } },
  } as unknown as Prisma.TransactionClient
  await delayAi({ tx, userId: file.userId, fileId: file.id })
  assert.deepEqual(writes[0], { where: { fileId: file.id, userId: file.userId, status: { in: ['queued', 'leased'] }, compressionDeadline: null },
    data: { compressionDeadline: later(300_000) } })
  assert.deepEqual(writes[1], { where: { fileId: file.id, userId: file.userId, status: 'leased', automaticRevoked: false,
    attempt: { gt: 0 }, compressionDeadline: { gt: at } }, data: { status: 'queued', attempt: { decrement: 1 },
      availableAt: at, workerId: null, leaseHash: null, leaseExpiresAt: null, executionModelId: null,
      executionModelRevision: null, errorCode: null } })
  assert.equal((writes[2] as any).data.status, 'cancelled')
  tx.file.findFirst = (async () => ({ ...file, providerFileId: 'other' })) as typeof tx.file.findFirst
  await delayAi({ tx, userId: file.userId, fileId: file.id })
  assert.equal(writes.length, 3)
})

test('replacement deletes stale jobs and respects current consent without switching the upload profile', async () => {
  const uploadProfile = { task: 'image.embedding', modelId: 'xenova/clip-vit-base-patch32', modelRevision: 'quantized-6b7c52' }
  const currentProfile = { task: 'image.embedding', modelId: 'google/siglip2-base-patch16-224', modelRevision: 'cpu-v1' }
  let policy = { ...defaultPolicy(), consent: true, faceConsent: false,
    tasks: defaultPolicy().tasks.map(row => row.task === 'face.analysis' ? { ...row, profileId: profileId(faceGrant), enabled: true }
      : row.task === 'image.embedding' ? { ...row, profileId: profileId(currentProfile), enabled: true }
        : row.task === 'image.classification' ? { ...row, enabled: true } : row) }
  const events: Array<[string, any]> = []
  const tx = {
    $queryRaw: async () => [{ userId: file.userId }],
    $executeRaw: async () => 1,
    file: { findFirst: async () => ({ uploadedAt: later(1000), mimeType: 'image/webp' }) },
    user: { findFirst: async () => ({ id: file.userId }) },
    aiAutomationPolicy: { findUnique: async () => policy },
    aiAutomationGrant: { findMany: async () => [
      { task: 'image.classification', profileId: null, effectiveAfter: at, effectiveUntil: null },
      { task: 'face.analysis', profileId: profileId(faceGrant), effectiveAfter: at, effectiveUntil: null },
      { task: 'image.embedding', profileId: profileId(uploadProfile), effectiveAfter: at, effectiveUntil: later(2000) },
      { task: 'image.embedding', profileId: profileId(currentProfile), effectiveAfter: later(2000), effectiveUntil: null },
    ] },
    aiOwnerProfile: { findMany: async () => [{ profileId: profileId(uploadProfile) }] },
    aiLabelTaxonomy: { findFirst: async () => ({ version: 1, document: DEFAULT_TAXONOMY_V1 }) },
    aiFaceMigrationMap: { deleteMany: async () => ({ count: 0 }) },
    aiFaceMigrationBlock: { deleteMany: async () => ({ count: 0 }) },
    aiFaceMigration: { updateMany: async () => ({ count: 0 }) },
    aiJob: { deleteMany: async (input: unknown) => { events.push(['delete', input]) },
      createMany: async (input: unknown) => { events.push(['create', input]) } },
  } as unknown as Prisma.TransactionClient
  await retireAi({ tx, userId: file.userId, fileId: file.id })
  assert.equal(events[0][0], 'delete')
  assert.deepEqual(events[0][1].where, { fileId: file.id, userId: file.userId })
  assert.equal(events[1][1].data.length, 2)
  assert.equal(events[1][1].data[0].task, 'image.classification')
  assert.equal(events[1][1].data[0].automatic, true)
  assert.equal(events[1][1].data[1].profileId, profileId(uploadProfile))
  assert.equal(events[1][1].data[1].modelId, uploadProfile.modelId)
  policy = { ...policy, consent: false }
  events.length = 0
  await retireAi({ tx, userId: file.userId, fileId: file.id })
  assert.deepEqual(events.map(row => row[0]), ['delete'])
})

test('local and cloud claim scan past a full delayed page without leasing or spending attempts', async () => {
  const { prisma } = await import('../../src/config/prisma.js')
  const { claimJob } = await import('../../src/modules/ai/job-service.js')
  const grant = { task: 'image.classification', modelId: 'model', modelRevision: 'v1' }
  const rows = Array.from({ length: 65 }, (_, i) => {
    const id = `file-${String(i).padStart(3, '0')}`
    return { ...file, id, fileId: id, jobId: `job-${String(i).padStart(3, '0')}`, task: grant.task,
      modelId: '', modelRevision: '', profileId: null, sourceVersion: null, scopeEpoch: null,
      priority: 10, availableAt: at, createdAt: at, compressionDeadline: null }
  })
  for (const managedKey of [null, 'cloud']) {
    const worker = { id: 'worker', userId: file.userId, status: 'active', managedKey, grants: [grant],
      maxConcurrency: 1, sessionHash: 'session', sessionExpiresAt: later(600_000) } as unknown as RegisteredWorker
    const writes: any[] = []
    let pages = 0
    const tx = {
      $queryRaw: async (query: TemplateStringsArray | { sql: string }) => {
        const sql = 'sql' in query ? query.sql : query.join('?')
        if (sql.includes('SELECT id FROM workers')) return [{ id: worker.id }]
        if (sql.includes('FROM users')) return [{ status: 'active', role: 'admin' }]
        if (sql.includes('UTC_TIMESTAMP')) return [{ ts: at }]
        if (sql.includes("j.status = 'leased'")) return []
        if (sql.includes('STRAIGHT_JOIN')) return pages++ === 0 ? rows.slice(0, 64) : rows.slice(64)
        if (sql.includes('FROM files')) return [rows[64]]
        if (sql.includes('FROM ai_jobs')) return [rows[64]]
        throw new Error(`unexpected query: ${sql}`)
      },
      registeredWorker: { findUniqueOrThrow: async () => worker },
      workerPolicy: { findUnique: async () => null },
      compressionJob: { findMany: async ({ where }: any) => where.fileId.in
        ? rows.slice(0, 64).map(row => ({ ...compression, fileId: row.fileId, sourceVersion: sourceVersion(row) })) : [] },
      aiJob: { count: async () => 0, update: async (input: any) => {
        writes.push(input)
        return { id: input.where.id, ...grant, attempt: 1, taxonomyVersion: 1, profileId: null,
          executionModelId: grant.modelId, executionModelRevision: grant.modelRevision }
      } },
    }
    const original = prisma.$transaction
    Reflect.set(prisma, '$transaction', async <T>(run: (value: typeof tx) => Promise<T>) => run(tx))
    try {
      const claimed = await claimJob(worker, new AbortController().signal)
      assert.equal(claimed?.id, rows[64].jobId)
      assert.equal(claimed?.attempt, 1)
      assert.equal(pages, 2)
      assert.deepEqual(writes.map(row => row.where.id), [rows[64].jobId])
    } finally { prisma.$transaction = original }
  }
})

test('video publication keeps the same face lease and results after the bounded wait; late claims use the new source', async () => {
  const { resultSourceVersion } = await import('../../src/modules/ai/result-source.js')
  const before = { ...file, mimeType: 'video/mp4' }
  const after = { ...before, providerFileId: 'compressed', compressedVersion: 'version', sizeBytes: 80n }
  const active = { ...compression, sourceVersion: sourceVersion(before) }
  const deadline = later(30 * 60_000)
  assert.equal(compressionDelay({ file: before, job, compressions: [active], now: later(1) })?.deadline.getTime(), deadline.getTime())
  assert.equal(compressionDelay({ file: before, job, compressions: [active], now: deadline }), null)
  assert.equal(compressionDelay({ file: after, job, compressions: [active], now: later(1) }), null)
  const calls: any[] = []
  let count = 2
  const frames = [{ digest: 'a'.repeat(64), timestampMs: 0 }]
  const updateMany = async (input: unknown) => { calls.push(input) }
  const tx = {
    aiJob: { findMany: async () => [{ id: 'running', ...faceGrant, profileId: faceProfileId, frameDigests: frames }, { id: 'published', frameDigests: null }], updateMany, count: async () => count },
    aiResult: { findMany: async () => [], updateMany },
    aiOwnerProfile: { findMany: async () => [] },
    aiPeopleFace: { findMany: async () => [] },
    aiPeopleThumbnail: { findMany: async () => [], updateMany },
    aiCanonicalPreview: { findMany: async () => [], deleteMany: async () => {}, updateMany }, file: { updateMany },
  }
  const replacement = { before, after, original: { etag: 'old', size: 123n }, output: { etag: 'new', size: 80n } }
  const publish = () => retireAi({ tx, userId: file.userId, fileId: file.id, replacement } as never)
  await publish()
  const [lease, result] = calls
  for (const update of [lease, result]) {
    assert.equal(update.where.sourceVersion, resultSourceVersion(before))
    assert.equal(update.where.videoFaceConsent, true)
    assert.equal(update.where.userId, file.userId)
    assert.deepEqual(update.data, { sourceVersion: resultSourceVersion(after) })
  }
  assert.ok(lease.where.status.in.includes('leased'))
  assert.ok(lease.where.status.in.includes('completed'))
  assert.equal(lease.where.automaticRevoked, false)
  assert.ok(lease.where.status.in.includes('failed'))
  assert.equal(result.where.jobId, undefined, 'a publication is independent of its latest attempt')
  assert.equal(calls.length, 2, 'no preview rows exist, so only the lease and result are relabeled')
  count = 0
  await publish()
  assert.equal(calls.at(-1).where.providerFileId, after.providerFileId)
  assert.deepEqual(calls.at(-1).data, { aiAutomationProcessedAt: null })
})

async function videoCarryFixture() {
  const { resultSourceVersion } = await import('../../src/modules/ai/result-source.js')
  const { canonicalIdentity, webpDimensions } = await import('../../src/modules/ai/canonical-preview.js')
  const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
  const { cropIdentityKey } = await import('../../src/modules/ai/people-crop-identity.js')
  const sharp = (await import('sharp')).default
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'
  const frame = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'green' } })
    .webp({ lossless: true }).toBuffer()
  const digest = frameDigest(frame)
  assert.ok(webpDimensions(frame))
  const box = [0.1, 0.1, 0.5, 0.5]
  const manifest = [{ digest, timestampMs: 0 }]
  const before = { ...file, mimeType: 'video/mp4', sizeBytes: 123n }
  const after = { ...before, providerFileId: 'compressed', compressedVersion: 'version', sizeBytes: 80n }
  const previous = resultSourceVersion(before)
  const sourceVersion = resultSourceVersion(after)
  const result = {
    id: 'result-1', userId: file.userId, fileId: file.id, profileId: faceProfileId,
    modelId: faceGrant.modelId, modelRevision: faceGrant.modelRevision,
    completedAt: at, result: { faces: [{ box, frameIndex: 0, score: 1, vector: faceVector(1), quality: faceQuality }] }, frameDigests: manifest,
    peopleSource: {
      available: true, userId: file.userId, resultId: 'result-1', profileId: faceProfileId,
      fileId: file.id, version: at,
    },
  }
  const identity = {
    faceId: 'face-1', userId: file.userId, fileId: file.id, profileId: faceProfileId,
    resultId: result.id, scopeEpoch: 3, version: at.getTime(), digest, box,
  }
  return {
    frame, digest, box, manifest, before, after, previous, sourceVersion, result,
    canonicalIdentity, resultSourceVersion, cropIdentityKey,
    oldCrop: cropIdentityKey({ ...identity, sourceVersion: previous }),
    newCrop: cropIdentityKey({ ...identity, sourceVersion }),
  }
}

async function makeCarryHarness(overrides: {
  original?: any
  output?: any
  result?: any
  scopeRows?: Array<{ profileId: string; scopeEpoch: number }>
  noBoundJob?: boolean
} = {}) {
  const fixture = await videoCarryFixture()
  const previews = new Map<string, any>()
  const crops = new Map<string, any>()
  const events: any[] = []
  let result = overrides.result ?? fixture.result
  let scopeRows = overrides.scopeRows ?? [{ profileId: faceProfileId, scopeEpoch: 3 }]
  const matchPreview = (row: any, where: any) => {
    if (where.userId !== undefined && row.userId !== where.userId) return false
    if (where.fileId !== undefined && row.fileId !== where.fileId) return false
    if (where.id !== undefined) {
      if (typeof where.id === 'string') {
        if (row.id !== where.id) return false
      } else if (Array.isArray(where.id.in)) {
        if (!where.id.in.includes(row.id)) return false
      } else if (Array.isArray(where.id.notIn)) {
        if (where.id.notIn.includes(row.id)) return false
      }
    }
    if (where.digest?.in !== undefined && !where.digest.in.includes(row.digest)) return false
    if (where.digest?.notIn !== undefined && where.digest.notIn.includes(row.digest)) return false
    if (where.expiresAt?.gt !== undefined && row.expiresAt.getTime() <= where.expiresAt.gt.getTime()) return false
    if (where.expiresAt?.lte !== undefined && row.expiresAt.getTime() > where.expiresAt.lte.getTime()) return false
    return true
  }
  const matchCrop = (row: any, where: any) => row.userId === where.userId && row.profileId === where.profileId &&
    row.faceId === where.faceId && (where.identity === undefined || row.identity === where.identity)
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) =>
      sql.join('').includes('FROM ai_owner_profiles') ? scopeRows : [],
    aiJob: {
      findMany: async () => overrides.noBoundJob ? [] : [{ id: 'running', ...faceGrant, profileId: faceProfileId, frameDigests: fixture.manifest }],
      updateMany: async (input: any) => { events.push(['job', input]) },
      count: async () => 1,
    },
    aiResult: {
      findMany: async () => [result],
      updateMany: async (input: any) => { events.push(['result', input]) },
    },
    aiPeopleFace: {
      findMany: async () => [{ id: 'face-1', userId: file.userId, fileId: file.id, resultId: 'result-1', profileId: faceProfileId, slot: 0 }],
    },
    aiPeopleThumbnail: {
      findMany: async () => [...crops.values()],
      updateMany: async ({ where, data }: any) => {
        events.push(['crop', { where, data }])
        let count = 0
        for (const row of crops.values()) {
          if (!matchCrop(row, where)) continue
          Object.assign(row, data)
          count += 1
        }
        return { count }
      },
    },
    aiCanonicalPreview: {
      findMany: async ({ where }: any) => [...previews.values()].filter(row => matchPreview(row, where)),
      deleteMany: async ({ where }: any) => {
        events.push(['preview-delete', { where }])
        let count = 0
        for (const [id, row] of previews) {
          if (!matchPreview(row, where)) continue
          previews.delete(id)
          count += 1
        }
        return { count }
      },
      updateMany: async ({ where, data }: any) => {
        events.push(['preview', { where, data }])
        let count = 0
        for (const row of previews.values()) {
          if (!matchPreview(row, where)) continue
          Object.assign(row, data)
          count += 1
        }
        return { count }
      },
      create: async (input: any) => {
        events.push(['preview-create', input])
        throw new Error('Unexpected canonical preview insert')
      },
    },
    file: { updateMany: async (input: any) => { events.push(['file', input]) } },
  }
  return {
    ...fixture, previews, crops, events,
    get result() { return result },
    set result(value) { result = value },
    get scopeRows() { return scopeRows },
    set scopeRows(value) { scopeRows = value },
    publish: (replacement: any = {}) => retireAi({ tx, userId: file.userId, fileId: file.id,
      replacement: {
        before: fixture.before, after: fixture.after,
        original: overrides.original ?? { etag: '""', observedEtag: '""', size: 123n },
        output: overrides.output ?? { etag: '"out"', size: 80n },
        ...replacement,
      } } as never),
  }
}

function cropRow(faceId: string, identity: string) {
  return { userId: file.userId, profileId: faceProfileId, faceId, identity }
}

function previewRow(input: {
  id: string
  userId?: string
  fileId?: string
  sourceVersion: string
  digest: string
  frame: Buffer
  expiresAt: Date
  createdAt?: Date
}) {
  return {
    id: input.id, userId: input.userId ?? file.userId, fileId: input.fileId ?? file.id,
    sourceVersion: input.sourceVersion, digest: input.digest, bytes: input.frame,
    sizeBytes: input.frame.length, expiresAt: input.expiresAt,
    createdAt: input.createdAt ?? new Date('2026-01-01T00:00:00Z'),
  }
}

test('compression preserves the last published crop and its exact canvas without a bound attempt', async () => {
  const h = await makeCarryHarness({ noBoundJob: true })
  const row = previewRow({ id: 'retained', sourceVersion: h.previous, digest: h.digest, frame: h.frame, expiresAt: new Date(0) })
  h.previews.set(row.id, row)
  h.crops.set(`${file.userId}:${faceProfileId}:face-1`, cropRow('face-1', h.oldCrop))
  await h.publish()
  assert.deepEqual(h.previews.get(row.id)?.bytes, h.frame)
  assert.equal(h.crops.get(`${file.userId}:${faceProfileId}:face-1`).identity, h.newCrop)
  const publication = h.events.find(([kind]) => kind === 'result')[1]
  assert.equal(publication.where.jobId, undefined)
  assert.equal(publication.data.sourceVersion, h.sourceVersion)
})

test('video publication carries a previously observed strong-proof preview across a quoted-empty original proof', async () => {
  const h = await makeCarryHarness()
  const seededProof = JSON.stringify(['s3', '"observed-before"', null, 123])
  const publicationOriginalProof = JSON.stringify(['s3', '""', null, 123])
  const outputProof = JSON.stringify(['s3', '"out"', null, 80])
  const oldHash = h.canonicalIdentity({
    userId: file.userId, fileId: file.id, sourceVersion: h.previous, proof: seededProof, digest: h.digest,
  }).sourceVersion
  const stalePublicationHash = h.canonicalIdentity({
    userId: file.userId, fileId: file.id, sourceVersion: h.previous, proof: publicationOriginalProof, digest: h.digest,
  }).sourceVersion
  assert.notEqual(oldHash, stalePublicationHash, 'old exact-proof carry would compute a mismatched source identity')
  const nextHash = h.canonicalIdentity({
    userId: file.userId, fileId: file.id, sourceVersion: h.sourceVersion, proof: outputProof, digest: h.digest,
  }).sourceVersion
  const expiresAt = new Date(Date.now() + 60_000)
  const createdAt = new Date('2026-01-01T00:00:00Z')
  const kept = previewRow({ id: 'kept', sourceVersion: oldHash, digest: h.digest, frame: h.frame, expiresAt, createdAt })
  const unrelated = previewRow({
    id: 'unrelated', fileId: 'other-file', sourceVersion: oldHash, digest: h.digest, frame: h.frame, expiresAt, createdAt,
  })
  h.previews.set(kept.id, kept)
  h.previews.set('corrupt', previewRow({
    id: 'corrupt', sourceVersion: oldHash, digest: h.digest, frame: Buffer.from(h.frame).reverse(), expiresAt, createdAt,
  }))
  h.previews.set('expired', previewRow({
    id: 'expired', sourceVersion: oldHash, digest: h.digest, frame: h.frame,
    expiresAt: new Date(Date.now() - 1_000), createdAt,
  }))
  h.previews.set(unrelated.id, unrelated)
  h.crops.set(`${file.userId}:${faceProfileId}:face-1`, cropRow('face-1', h.oldCrop))
  h.crops.set(`${file.userId}:${faceProfileId}:face-2`, cropRow('face-2', h.oldCrop))

  await h.publish()

  const previewUpdates = h.events.filter(([kind]) => kind === 'preview')
  assert.equal(previewUpdates.length, 1, 'only the verified unexpired exact frame is carried')
  assert.equal(previewUpdates[0][1].where.id, 'kept')
  assert.deepEqual(previewUpdates[0][1].data, { sourceVersion: nextHash })
  assert.equal(h.events.some(([kind]) => kind === 'preview-create'), false, 'carry never adds a row or quota')
  const carried = h.previews.get('kept')
  assert.equal(carried.sourceVersion, nextHash)
  assert.ok(Buffer.from(carried.bytes).equals(h.frame), 'carried bytes are unchanged')
  assert.equal(carried.sizeBytes, h.frame.length)
  assert.equal(carried.expiresAt.getTime(), expiresAt.getTime(), 'carry preserves expiry')
  assert.equal(carried.createdAt.getTime(), createdAt.getTime())
  assert.equal(h.previews.has('corrupt'), false, 'unverified frames are not restored')
  assert.equal(h.previews.has('expired'), false, 'expired frames are not restored')
  assert.equal(h.previews.get('unrelated').sourceVersion, oldHash, 'unaffected file previews stay unchanged')
  assert.ok(Buffer.from(h.previews.get('unrelated').bytes).equals(h.frame))
  const cropUpdates = h.events.filter(([kind]) => kind === 'crop')
  assert.equal(cropUpdates.length, 1, 'only the exact old crop identity is relabeled')
  assert.equal(cropUpdates[0][1].where.faceId, 'face-1')
  assert.equal(cropUpdates[0][1].where.identity, h.oldCrop)
  assert.equal(cropUpdates[0][1].data.identity, h.newCrop)
  assert.equal(h.crops.get(`${file.userId}:${faceProfileId}:face-2`).identity, h.oldCrop, 'unaffected crops stay unchanged')
})

test('quoted-empty output ETags never relabel previews while eligible crops carry independently', async () => {
  const outputs = [
    { etag: '""', size: 80n },
    { etag: '""', observedEtag: '""', size: 80n },
    { etag: '"out"', observedEtag: '""', size: 80n },
  ]
  for (const output of outputs) {
    const h = await makeCarryHarness({ output })
    const seededProof = JSON.stringify(['s3', '"observed-before"', null, 123])
    const oldHash = h.canonicalIdentity({
      userId: file.userId, fileId: file.id, sourceVersion: h.previous, proof: seededProof, digest: h.digest,
    }).sourceVersion
    const expiresAt = new Date(Date.now() + 60_000)
    const createdAt = new Date('2026-01-01T00:00:00Z')
    const kept = previewRow({ id: 'kept', sourceVersion: oldHash, digest: h.digest, frame: h.frame, expiresAt, createdAt })
    h.previews.set(kept.id, kept)
    h.previews.set('expired', previewRow({
      id: 'expired', sourceVersion: oldHash, digest: h.digest, frame: h.frame,
      expiresAt: new Date(Date.now() - 1_000), createdAt,
    }))
    h.crops.set(`${file.userId}:${faceProfileId}:face-1`, cropRow('face-1', h.oldCrop))
    h.crops.set(`${file.userId}:${faceProfileId}:face-2`, cropRow('face-2', h.oldCrop))

    await h.publish()

    assert.equal(h.events.filter(([kind]) => kind === 'preview').length, 0, 'never relabel under quoted-empty output proof')
    assert.equal(h.events.some(([kind]) => kind === 'preview-create'), false)
    const preserved = h.previews.get('kept')
    assert.equal(preserved.sourceVersion, oldHash, 'source preview stays under its original identity')
    assert.ok(Buffer.from(preserved.bytes).equals(h.frame), 'eligible source preview bytes are unchanged')
    assert.equal(preserved.expiresAt.getTime(), expiresAt.getTime())
    assert.equal(preserved.createdAt.getTime(), createdAt.getTime())
    assert.equal(h.previews.has('expired'), true, 'published exact frames outlive the staging cache')
    const cropUpdates = h.events.filter(([kind]) => kind === 'crop')
    assert.equal(cropUpdates.length, 1, 'verified crops migrate independently of preview proof')
    assert.equal(cropUpdates[0][1].where.faceId, 'face-1')
    assert.equal(cropUpdates[0][1].data.identity, h.newCrop)
    assert.equal(h.crops.get(`${file.userId}:${faceProfileId}:face-2`).identity, h.oldCrop)
  }
})

test('crop migration requires the exact linked People source and current profile scope', async () => {
  const cases: Array<[string, (h: Awaited<ReturnType<typeof makeCarryHarness>>) => void]> = [
    ['missing link', h => { h.result = { ...h.result, peopleSource: null } }],
    ['unavailable link', h => { h.result = { ...h.result, peopleSource: { ...h.result.peopleSource, available: false } } }],
    ['wrong owner', h => { h.result = { ...h.result, peopleSource: { ...h.result.peopleSource, userId: 'other-owner' } } }],
    ['wrong file', h => { h.result = { ...h.result, peopleSource: { ...h.result.peopleSource, fileId: 'other-file' } } }],
    ['wrong profile', h => { h.result = { ...h.result, peopleSource: { ...h.result.peopleSource, profileId: 'other-profile' } } }],
    ['wrong result', h => { h.result = { ...h.result, peopleSource: { ...h.result.peopleSource, resultId: 'other-result' } } }],
    ['outdated version', h => { h.result = { ...h.result, peopleSource: { ...h.result.peopleSource, version: new Date(at.getTime() + 1) } } }],
    ['erasing or missing profile scope', h => { h.scopeRows = [] }],
  ]
  for (const [name, mutate] of cases) {
    const h = await makeCarryHarness()
    const seededProof = JSON.stringify(['s3', '"observed-before"', null, 123])
    const oldHash = h.canonicalIdentity({
      userId: file.userId, fileId: file.id, sourceVersion: h.previous, proof: seededProof, digest: h.digest,
    }).sourceVersion
    h.previews.set('kept', previewRow({
      id: 'kept', sourceVersion: oldHash, digest: h.digest, frame: h.frame, expiresAt: new Date(Date.now() + 60_000),
    }))
    h.crops.set(`${file.userId}:${faceProfileId}:face-1`, cropRow('face-1', h.oldCrop))
    mutate(h)
    await h.publish()
    assert.equal(h.events.filter(([kind]) => kind === 'crop').length, 0, name)
    assert.equal(h.crops.get(`${file.userId}:${faceProfileId}:face-1`).identity, h.oldCrop, name)
  }
})

test('crop migration succeeds across epoch bumps for a valid linked People source', async () => {
  const h = await makeCarryHarness()
  h.scopeRows = [{ profileId: faceProfileId, scopeEpoch: 4 }]
  h.crops.set(`${file.userId}:${faceProfileId}:face-1`, cropRow('face-1', h.oldCrop))
  await h.publish()
  const cropUpdates = h.events.filter(([kind]) => kind === 'crop')
  assert.equal(cropUpdates.length, 1)
  assert.equal(cropUpdates[0][1].where.identity, h.oldCrop)
  assert.equal(h.crops.get(`${file.userId}:${faceProfileId}:face-1`).identity, h.newCrop)
})
