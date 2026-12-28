import { beforeAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { faceGrant } from './face-fixture.js'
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
    aiJob: { findMany: async () => [{ id: 'running', frameDigests: frames }, { id: 'published', frameDigests: null }], updateMany, count: async () => count },
    aiResult: { findMany: async () => [{ frameDigests: frames }], updateMany },
    aiCanonicalPreview: { deleteMany: async () => {}, updateMany }, file: { updateMany },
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
  assert.deepEqual(result.where.jobId.in, ['running', 'published'])
  assert.equal(calls.length, 3)
  count = 0
  await publish()
  assert.equal(calls.at(-1).where.providerFileId, after.providerFileId)
  assert.deepEqual(calls.at(-1).data, { aiAutomationProcessedAt: null })
})
