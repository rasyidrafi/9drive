import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { PrismaClient } from '@prisma/client'

const database = process.env.RECOVERY_TEST_DATABASE_URL
test.skipIf(!database)('the previous populated schema upgrades to external workers without losing user choices', async () => {
  const url = new URL(database!)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.pathname, '/recovery_job_test')
  const db = new PrismaClient({ datasourceUrl: database })
  try {
    const file = await db.file.findUniqueOrThrow({ where: { id: 'file' }, include: { thumbnailOverride: true } })
    assert.equal(file.providerFileId, 'original')
    assert.equal(file.contentSha256, 'a'.repeat(64))
    assert.equal(file.thumbnailOverride?.requestStatus, 'queued')
    assert.equal(file.thumbnailOverride.requestSource, file.thumbnailOverrideSource)
    assert.equal(file.thumbnailOverride.requestTimestampMs, 1234)
    assert.equal(file.thumbnailOverride.requestId?.length, 64)
    const old = await db.mediaRecoveryJob.findMany({ where: { fileId: file.id } })
    assert.equal(old.length, 3)
    for (const job of old) {
      assert.equal(job.previewRestricted, job.id !== 'normal')
      assert.equal(job.status, job.id === 'normal' ? 'WAITING_SOURCE' : 'QUEUED')
      assert.equal(job.attempt, 0)
      assert.equal(job.outcome, null)
      assert.equal(job.outputDigest, null)
      assert.equal(job.artifactKey, null)
      assert.equal(job.completedAt, null)
      assert.equal(job.coverageSummary, null)
    }
    const thumb = await db.mediaJob.findUniqueOrThrow({ where: { id: 'thumb' } })
    assert.equal(thumb.status, 'queued')
    assert.equal(thumb.outputKey, null)
    assert.equal((await db.compressionJob.findUniqueOrThrow({ where: { id: 'compress' } })).status, 'queued')
    assert.equal(await db.aiCanonicalPreview.count(), 0)
    const previous = await db.registeredWorker.findUniqueOrThrow({ where: { id: 'managed' } })
    assert.equal(previous.status, 'revoked')
    assert.equal(previous.credentialHash, null)
    assert.equal((await db.registeredWorker.findUniqueOrThrow({ where: { id: 'external' } })).status, 'active')
    for (const policy of await db.mediaPolicy.findMany()) {
      assert.equal(policy.imageRouting, policy.userId === 'owner' ? 'worker:external' : 'external-only')
      assert.equal(policy.videoRouting, 'external-only')
    }
    const where = { userId: 'owner' }
    const specific = { mode: 'specific', workerId: 'external' }
    assert.deepEqual(JSON.parse((await db.workerPolicy.findUniqueOrThrow({ where })).routing), {
      'video.rendition': specific, 'image.preview': { mode: 'external-only' },
    })
    assert.deepEqual(JSON.parse((await db.compressionPolicy.findUniqueOrThrow({ where })).routing!), { 'video.compress': specific })
    assert.equal((await db.compressionPolicy.findUniqueOrThrow({ where: { userId: 'other' } })).routing, null)
    assert.equal((await db.workerPolicy.findUniqueOrThrow({ where: { userId: 'other' } })).routing, '{}')
  } finally {
    await db.$disconnect()
  }
})
