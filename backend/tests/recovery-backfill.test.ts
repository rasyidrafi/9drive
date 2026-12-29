import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const database = process.env.RECOVERY_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/recovery_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), MEDIA_RECOVERY_ENABLED: 'true' })
const { prisma } = await import('../src/config/prisma.js')
const { sourceVersion } = await import('../src/modules/media/version.js')
const { backfillRecoveryFailures } = await import('../src/modules/recovery/backfill.js')
afterAll(async () => { await prisma.$disconnect() })

test.skipIf(!database)('backfill enrolls provable sources, preserves existing verification and reports unsupported sources', async () => {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const googleAccount = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 'google_drive',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const create = async (provider: string, checksum: string | null, pendingSha256: string | null, verifyAfter: Date | null = null) => {
      const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: provider === 'google_drive' ? googleAccount.id : account.id, provider,
        providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: 10n,
        checksum, pendingSha256, verifyAfter } })
      await prisma.compressionJob.create({ data: { fileId: file.id, userId: owner.id, sourceVersion: sourceVersion(file),
        task: 'video', mode: 'auto', status: 'skipped', originalBytes: file.sizeBytes, mimeType: file.mimeType, errorCode: 'RECOVERY_FAILED' } })
      return file
    }
    const google = await create('google_drive', 'a'.repeat(32), null)
    const s3 = await create('s3', null, 'b'.repeat(64))
    const unknown = await create('s3', null, null)
    const badGoogle = await create('google_drive', null, null)
    const invalidDigest = await create('s3', null, null)
    await prisma.file.update({ where: { id: invalidDigest.id }, data: { contentSha256: 'invalid' } })
    const priorDate = new Date(Date.now() + 3600_000)
    const pending = await create('s3', null, null, priorDate)
    const stale = await create('google_drive', 'c'.repeat(32), null)
    await prisma.file.update({ where: { id: stale.id }, data: { checksum: 'd'.repeat(32) } })
    await backfillRecoveryFailures({ limit: 20 })
    for (const file of [unknown, s3]) {
      assert.ok((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).verifyAfter)
      assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, 'WAITING_SOURCE')
    }
    for (const file of [invalidDigest]) {
      const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })
      assert.equal(job.status, 'UNAVAILABLE')
      assert.equal(job.reasonCode, 'SOURCE_VERIFICATION_UNAVAILABLE')
      assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).verifyAfter, null)
    }
    assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: pending.id } })).verifyAfter?.getTime(), priorDate.getTime())
    assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: pending.id } })).status, 'WAITING_SOURCE')
    for (const file of [google, badGoogle, stale]) {
      assert.equal(await prisma.mediaRecoveryJob.count({ where: { fileId: file.id } }), 0)
      assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).verifyAfter, null)
    }
    await backfillRecoveryFailures({ limit: 20 })
    assert.equal(await prisma.mediaRecoveryJob.count({ where: { userId: owner.id } }), 4)
  } finally {
    await prisma.user.delete({ where: { id: owner.id } })
  }
})

test.skipIf(!database)('release retry preserves worker plans and ignores changed, completed, unverified and no-savings jobs', async () => {
  const { retryBeforeUpgrade } = await import('../src/modules/compression/recovery-retry.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: randomUUID()+'@example.test', passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const workerPlan = JSON.stringify({ pinned: true, preferences: [{ workerId: randomUUID(), profileId: 'default' }] })
    await prisma.compressionPolicy.create({ data: { userId: owner.id, mode: 'replace' } })
    const create = async (code: string, status = 'skipped') => {
      const image = code === 'RESOURCE_LIMIT_EXCEEDED'
      const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
        providerFileId: randomUUID(), name: 'fixture', mimeType: image ? 'image/webp' : 'video/mp4',
        sizeBytes: 1_000_000n, contentSha256: 'a'.repeat(64) } })
      return await prisma.compressionJob.create({ data: { fileId: file.id, userId: owner.id, sourceVersion: sourceVersion(file),
        task: image ? 'image.compress' : 'video.compress', mode: 'replace', status, originalBytes: file.sizeBytes,
        workerPlan, mimeType: file.mimeType, errorCode: code } })
    }
    const image = await create('RESOURCE_LIMIT_EXCEEDED')
    const video = await create('RECOVERY_FAILED')
    const otherFailure = await create('RECOVERY_FAILED')
    const otherDigest = await create('RECOVERY_FAILED')
    const changed = await create('RECOVERY_FAILED')
    for (const job of [image, otherFailure, otherDigest, changed]) {
      await prisma.mediaRecoveryJob.create({ data: {
        userId: owner.id, fileId: job.fileId, sourceVersion: job.sourceVersion, sourceBytes: job.originalBytes,
        policyVersion: 1, sourceSha256: (job === otherDigest ? 'b' : 'a').repeat(64),
        status: 'UNAVAILABLE', outcome: 'UNAVAILABLE', attempt: 3, completedAt: new Date(),
        reasonCode: job === otherFailure ? 'ATTEMPTS_EXHAUSTED' : 'DIRECT_STORAGE_UNSUPPORTED',
      } })
    }
    const unverified = await create('RECOVERY_FAILED')
    const completed = await create('RECOVERY_FAILED', 'completed')
    const saved = await create('INSUFFICIENT_SAVINGS')
    await prisma.file.update({ where: { id: changed.fileId }, data: { providerFileId: randomUUID() } })
    await prisma.file.update({ where: { id: unverified.fileId }, data: { pendingSha256: 'b'.repeat(64) } })
    const cutoff = new Date(Date.now() + 1_000)
    assert.equal(await retryBeforeUpgrade(video.id, video.updatedAt), false)
    for (const job of [image, video]) {
      assert.equal(await retryBeforeUpgrade(job.id, cutoff), true)
      assert.equal(await retryBeforeUpgrade(job.id, cutoff), false)
      const current = await prisma.compressionJob.findUniqueOrThrow({ where: { id: job.id } })
      assert.equal(current.status, 'queued')
      assert.equal(current.workerPlan, workerPlan)
      assert.equal(current.errorCode, null)
      const recovery = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: job.fileId } })
      assert.equal(recovery.status, 'QUEUED')
      assert.equal(recovery.reasonCode, null)
      assert.equal(recovery.completedAt, null)
      assert.equal(recovery.outcome, null)
      assert.equal(recovery.attempt, 0)
    }
    for (const job of [changed, unverified, completed, saved]) assert.equal(await retryBeforeUpgrade(job.id, cutoff), false)
    for (const job of [otherFailure, otherDigest]) assert.equal(await retryBeforeUpgrade(job.id, cutoff), true)
    for (const job of [otherFailure, otherDigest, changed]) {
      const recovery = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: job.fileId } })
      assert.equal(recovery.status, 'UNAVAILABLE')
      assert.equal(recovery.attempt, 3)
    }
    assert.equal(await prisma.mediaRecoveryJob.count({ where: { userId: owner.id } }), 5)
  } finally {
    await prisma.user.delete({ where: { id: owner.id } })
  }
})
