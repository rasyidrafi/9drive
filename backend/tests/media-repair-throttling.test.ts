import { afterEach, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type { File, MediaJob } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')
const { enqueueInTransaction } = require('../src/modules/media/queue.js') as typeof import('../src/modules/media/queue.js')

function fixture(index: number): File {
  return {
    id: `file-${index}`, userId: 'owner', connectedAccountId: 'account', folderId: null,
    provider: 's3', providerFileId: `object-${index}`, name: 'photo.png', storageMimeType: null, mimeType: 'image/png',
    sizeBytes: 100n, checksum: null, status: 'active', starred: false, capturedAt: null,
    mediaWidth: null, mediaHeight: null,
    originalSha256: null, originalSizeBytes: null, contentSha256: null,
    pendingSha256: null, verifyAfter: null,
    localPlacement: false, providerMissing: false, compressedVersion: null,
    thumbnailPositionX: 0.5, thumbnailPositionY: 0.5, thumbnailOverrideVersion: null, thumbnailOverrideSource: null,
    galleryAt: new Date(0), animationDelaysMs: null, mediaIndexedAt: null, uploadedAt: null, aiAutomationProcessedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0), deletedAt: null,
  }
}

test('repairs have a shared per-process burst and a persisted per-identity cooldown', async () => {
  let time = performance.now()
  spyOn(performance, 'now').mockImplementation(() => time)
  const completedAt = new Date('2025-01-01T00:00:00.000Z')
  const files = Array.from({ length: 21 }, (_, index) => fixture(index))
  const jobs = new Map(files.map((file, index) => [file.id, {
    id: `job-${index}`, fileId: file.id, userId: file.userId, task: 'image.thumbnail',
    sourceVersion: sourceVersion(file), profileVersion: 1, status: 'completed', priority: 10,
    attempt: 1, availableAt: new Date(0), workerId: null, leaseHash: null, leaseExpiresAt: null,
    outputKey: `output-${index}`, outputBytes: 123, errorCode: null,
    createdAt: new Date(0), updatedAt: completedAt,
  } as MediaJob]))
  const tx = {
    mediaPolicy: { findUnique: async () => null },
    mediaJob: {
      createMany: async () => ({ count: 0 }),
      updateMany: async ({ where, data }: any) => {
        const job = [...jobs.values()].find(value => value.id === where.id)!
        if (job.status !== where.status || job.outputKey !== where.outputKey ||
            job.updatedAt.getTime() !== where.updatedAt.getTime()) return { count: 0 }
        Object.assign(job, data)
        return { count: 1 }
      },
    },
    $queryRaw: async (_sql: TemplateStringsArray, fileId: string) => [{ ...jobs.get(fileId) }],
  } as any

  const first = jobs.get(files[0].id)!
  await enqueueInTransaction(tx, { file: files[0], priority: 100, repair: { outputKey: 'stale', updatedAt: completedAt } })
  assert.equal(first.status, 'completed', 'stale observations neither queue nor spend a token')
  for (let i = 0; i < 20; i++) {
    const job = jobs.get(files[i].id)!
    await enqueueInTransaction(tx, { file: files[i], priority: 100, repair: { outputKey: job.outputKey, updatedAt: job.updatedAt } })
    assert.equal(job.status, 'queued')
    assert.equal(job.availableAt.getTime(), completedAt.getTime() + 60_000)
    assert.equal(job.priority, 100)
    assert.equal(job.outputKey, null)
  }
  const last = jobs.get(files[20].id)!
  await enqueueInTransaction(tx, { file: files[20], priority: 100, repair: { outputKey: last.outputKey, updatedAt: last.updatedAt } })
  assert.equal(last.status, 'completed', 'the 21st repair waits instead of fanning out')
  time += 3_010 // 20 tokens/minute, with a small margin for floating-point rounding.
  await enqueueInTransaction(tx, { file: files[20], priority: 100, repair: { outputKey: last.outputKey, updatedAt: last.updatedAt } })
  assert.equal(last.status, 'queued')
  assert.equal(last.availableAt.getTime(), completedAt.getTime() + 60_000)

  // Even after a repair completes, a repeated corruption cannot run until a
  // minute after that completion; the timestamp survives process restarts.
  time += 3_010
  last.status = 'completed'
  last.outputKey = 'replacement'
  last.updatedAt = new Date(completedAt.getTime() + 120_000)
  await enqueueInTransaction(tx, { file: files[20], priority: 100, repair: { outputKey: last.outputKey, updatedAt: last.updatedAt } })
  assert.equal(last.availableAt.getTime(), completedAt.getTime() + 180_000)
})

afterEach(() => { mock.restore() })
