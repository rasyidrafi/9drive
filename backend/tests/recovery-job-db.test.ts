import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const testDatabase = process.env.RECOVERY_TEST_DATABASE_URL
if (testDatabase) {
  const url = new URL(testDatabase)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/recovery_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, {
  DATABASE_URL: testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), MEDIA_RECOVERY_ENABLED: 'true',
})
const { prisma } = await import('../src/config/prisma.js')
const { enqueueRecoveryInTransaction, claimRecoveryJob, heartbeatRecoveryJob, finishRecoveryJob } = await import('../src/modules/recovery/job.js')
afterAll(async () => { await prisma.$disconnect() })

test.skipIf(!testDatabase)('recovery publication is visible to a fenced legacy writer in an existing transaction', async () => {
  const { requiresRecoveryPresentation } = await import('../src/modules/recovery/restrictions.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'x', mimeType: 'image/gif', sizeBytes: 10n, contentSha256: 'a'.repeat(64) } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    const first = await claimRecoveryJob(15_000)
    assert.ok(first)
    assert.equal(await finishRecoveryJob(first, { kind: 'capacity', reasonCode: 'REMOTE_CAPACITY', delayMs: 60_000 }), true)
    const deferred = await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: first.job.id } })
    assert.equal(deferred.status, 'RETRY_WAIT')
    assert.equal(deferred.attempt, 0)
    assert.equal(deferred.leaseToken, null)
    assert.equal(await claimRecoveryJob(15_000), null)
    await prisma.mediaRecoveryJob.update({ where: { id: deferred.id }, data: { availableAt: new Date(0) } })
    const claim = await claimRecoveryJob(15_000)
    assert.ok(claim)
    assert.equal(claim.job.id, first.job.id)
    assert.equal(claim.job.attempt, 1)
    assert.notEqual(claim.token, first.token)
    const oldJob = await prisma.mediaJob.create({ data: { fileId: file.id, userId: owner.id, sourceVersion: claim.job.sourceVersion,
      task: 'image.thumbnail', profileVersion: 1, status: 'leased', attempt: 2, sourceEtag: '"source"', leaseHash: 'e'.repeat(64),
      leaseExpiresAt: new Date(Date.now() + 30000) } })
    await prisma.$transaction(async tx => {
      assert.equal(await requiresRecoveryPresentation(file, tx), false)
      assert.equal(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'REPAIRED', artifactKey: 'b'.repeat(64),
        outputDigest: 'c'.repeat(64), outputMime: 'image/gif', outputBytes: 11n }), true)
      const requeued = await tx.mediaJob.findUniqueOrThrow({ where: { id: oldJob.id } })
      assert.equal(requeued.status, 'queued')
      assert.equal(requeued.leaseHash, null)
      assert.equal(requeued.attempt, 0)
      assert.equal(requeued.sourceEtag, null)
      const { thumbnailInput } = await import('../src/modules/media/recovered-input.js')
      assert.deepEqual(await thumbnailInput(file, tx), { bytes: 11n, pin: `recovery:${'b'.repeat(64)}:${'c'.repeat(64)}` })
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
      assert.equal(await requiresRecoveryPresentation(file, tx), true)
    }, { isolationLevel: 'ReadCommitted' })
  } finally {
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
    await prisma.user.deleteMany({ where: { id: owner.id } })
  }
})

test.skipIf(!testDatabase)('migration enforces owner identity and claims enforce source, account, owner and lease fences', async () => {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  const other = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'a'.repeat(64) } })
    await assert.rejects(prisma.mediaRecoveryJob.create({ data: { userId: other.id, fileId: file.id,
      sourceVersion: 'a'.repeat(64), sourceBytes: 10n, policyVersion: 1 } }))
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    assert.equal(await prisma.mediaRecoveryJob.count(), 1)
    const otherAccount = await prisma.connectedAccount.create({ data: { userId: other.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'other@example.test', scopes: [] } })
    const otherFile = await prisma.file.create({ data: { userId: other.id, connectedAccountId: otherAccount.id, provider: 's3',
      providerFileId: randomUUID(), name: 'other', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'b'.repeat(64) } })
    await prisma.mediaRecoveryJob.updateMany({ where: { fileId: file.id }, data: { priority: 100 } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file: otherFile, enabled: true }))
    const staleFile = await prisma.file.create({ data: { userId: other.id, connectedAccountId: otherAccount.id, provider: 's3',
      providerFileId: randomUUID(), name: 'stale', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'c'.repeat(64) } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file: staleFile, enabled: true, priority: 200 }))
    await prisma.file.update({ where: { id: staleFile.id }, data: { checksum: 'new-source' } })
    await prisma.connectedAccount.update({ where: { id: account.id }, data: { status: 'disconnected' } })
    const otherClaim = await claimRecoveryJob(5000)
    assert.equal(otherClaim?.job.fileId, otherFile.id)
    assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: staleFile.id } })).status, 'SUPERSEDED')
    assert.ok(otherClaim)
    assert.equal(await finishRecoveryJob(otherClaim, { kind: 'terminal', outcome: 'NOT_MEDIA' }), true)
    await prisma.connectedAccount.update({ where: { id: account.id }, data: { status: 'connected' } })
    await prisma.user.update({ where: { id: owner.id }, data: { status: 'inactive' } })
    assert.equal(await claimRecoveryJob(5000), null)
    await prisma.user.update({ where: { id: owner.id }, data: { status: 'active' } })
    const claim = await claimRecoveryJob(5000)
    assert.ok(claim)
    assert.equal(await heartbeatRecoveryJob(claim, { leaseMs: 5000 }), true)
    assert.equal(await heartbeatRecoveryJob({ ...claim, token: 'wrong' }, { leaseMs: 5000 }), false)
    await prisma.file.update({ where: { id: file.id }, data: { checksum: 'changed' } })
    assert.equal(await heartbeatRecoveryJob(claim, { leaseMs: 5000 }), false)
    assert.equal(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'NOT_MEDIA' }), false)
    await prisma.file.update({ where: { id: file.id }, data: { checksum: null } })
    await prisma.mediaRecoveryJob.update({ where: { id: claim.job.id }, data: { leaseExpiresAt: new Date(0) } })
    assert.equal(await heartbeatRecoveryJob(claim, { leaseMs: 5000 }), false)
    const next = await claimRecoveryJob(5000)
    assert.ok(next)
    assert.notEqual(next.token, claim.token)
    assert.equal(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'NOT_MEDIA' }), false)
    assert.equal(await finishRecoveryJob(next, { kind: 'terminal', outcome: 'NOT_MEDIA' }), true)
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } })
  }
})


test.skipIf(!testDatabase)('backfill only registers failures for the still-current source', async () => {
  const { backfillRecoveryFailures } = await import('../src/modules/recovery/backfill.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const createFile = () => prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'a'.repeat(64) } })
    const current = await createFile()
    const stale = await createFile()
    for (const file of [current, stale]) {
      await prisma.compressionJob.create({ data: { fileId: file.id, userId: owner.id, sourceVersion: sourceVersion(file),
        task: 'video', mode: 'auto', status: 'skipped', originalBytes: file.sizeBytes,
        mimeType: file.mimeType, errorCode: 'RECOVERY_FAILED' } })
    }
    await prisma.file.update({ where: { id: stale.id }, data: { checksum: 'changed' } })
    assert.equal(await backfillRecoveryFailures({ limit: 20 }), null)
    assert.equal(await prisma.mediaRecoveryJob.count({ where: { fileId: stale.id } }), 0)
    const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: current.id } })
    assert.equal(job.priority, -10)
    assert.equal(job.status, 'QUEUED')
    await backfillRecoveryFailures({ limit: 20 })
    assert.equal(await prisma.mediaRecoveryJob.count({ where: { fileId: current.id } }), 1)
  } finally {
    await prisma.user.delete({ where: { id: owner.id } })
  }
})

test.skipIf(!testDatabase)('disabled format or partial outcome stays deferred until its matching setting is enabled', async () => {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'fixture', mimeType: 'image/gif', sizeBytes: 60n, contentSha256: 'a'.repeat(64) } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    const unrelated = { profiles: new Set(['png']), partialGif: false }
    const matching = { profiles: new Set(['gif']), partialGif: false }
    const first = await claimRecoveryJob(5000, { policy: unrelated })
    assert.ok(first)
    await finishRecoveryJob(first, { kind: 'profile', reasonCode: 'RECOVERY_PROFILE_DISABLED', detectedFormat: 'gif', detectedKind: 'image' })
    assert.equal(await claimRecoveryJob(5000, { policy: unrelated }), null)
    assert.equal(await claimRecoveryJob(5000, { policy: unrelated }), null)
    const next = await claimRecoveryJob(5000, { policy: matching })
    assert.ok(next)
    assert.equal(next.job.attempt, 1)
    await finishRecoveryJob(next, { kind: 'profile', reasonCode: 'RECOVERY_PARTIAL_GIF_DISABLED', detectedFormat: 'gif', detectedKind: 'image' })
    assert.equal(await claimRecoveryJob(5000, { policy: matching }), null)
    const last = await claimRecoveryJob(5000, { policy: { ...matching, partialGif: true } })
    assert.ok(last)
    assert.equal(last.job.attempt, 1)
  } finally { await prisma.user.delete({ where: { id: owner.id } }) }
})


test.skipIf(!testDatabase)('verification completed during a pause can resume only the same enrolled generation', async () => {
  const { resumeVerifiedRecoveryJobs, sourceVerifiedInTransaction } = await import('../src/modules/recovery/job.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    for (const changed of [false, true]) {
      const digest = 'a'.repeat(64)
      const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
        providerFileId: randomUUID(), name: 'fixture', mimeType: 'image/gif', sizeBytes: 60n, pendingSha256: digest } })
      await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
      await prisma.$transaction(async tx => {
        const verified = await tx.file.update({ where: { id: file.id }, data: { pendingSha256: null, contentSha256: digest,
          ...(changed ? { checksum: 'new-generation' } : {}) } })
        await sourceVerifiedInTransaction(tx, { file: verified, enabled: false })
      })
      assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, 'WAITING_SOURCE')
      await resumeVerifiedRecoveryJobs(undefined)
      assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, changed ? 'WAITING_SOURCE' : 'QUEUED')
    }
  } finally { await prisma.user.delete({ where: { id: owner.id } }) }
})
