import { afterAll, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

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
const { acceptVerifiedDigest } = await import('../src/modules/uploads/content-verification.js')
const { enqueueRecoveryInTransaction } = await import('../src/modules/recovery/job.js')
const original = Buffer.from('stored bytes')
const digest = createHash('sha256').update(original).digest('hex')
afterAll(async () => { await prisma.$disconnect() })

async function fixture() {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  onTestFinished(async () => { await prisma.user.delete({ where: { id: owner.id } }) })
  const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
    providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
  const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
    providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: BigInt(original.length),
    pendingSha256: digest, verifyAfter: new Date() } })
  await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
  const worker = await prisma.registeredWorker.create({ data: { userId: owner.id, name: 'fixture', status: 'active',
    grants: [], credentialHash: 'credential', processingGrants: ['image.rendition'] } })
  const oldWorker = process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
  const oldTasks = process.env.MEDIA_RECOVERY_REMOTE_TASKS
  process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = worker.id
  process.env.MEDIA_RECOVERY_REMOTE_TASKS = 'image.recovery'
  onTestFinished(() => {
    if (oldWorker === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
    else process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = oldWorker
    if (oldTasks === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_TASKS
    else process.env.MEDIA_RECOVERY_REMOTE_TASKS = oldTasks
  })
  return { file, pinned: { workerId: worker.id, ownerId: owner.id, credentialHash: 'credential', tasks: ['image.recovery'] } }
}


test.skipIf(!database)('verified digest promotes pending recovery', async () => {
  const { file, pinned } = await fixture()
  assert.equal(await acceptVerifiedDigest(file, { digest, pinned }), true)
  const updated = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  assert.equal(updated.contentSha256, digest)
  assert.equal(updated.pendingSha256, null)
  const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })
  assert.equal(job.status, 'QUEUED')
  assert.equal(job.sourceSha256, digest)
})

test.skipIf(!database)('worker digest isolates a mismatched original without promoting recovery', async () => {
  const { file, pinned } = await fixture()
  const actual = 'b'.repeat(64)
  assert.equal(await acceptVerifiedDigest(file, { digest: actual, pinned }), true)
  const updated = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  assert.equal(updated.contentSha256, actual)
  assert.equal(updated.pendingSha256, digest)
  assert.equal(updated.status, 'integrity_failed')
  assert.equal(updated.verifyAfter, null)
  assert.equal(updated.originalSha256, null)
  assert.equal(updated.providerFileId, file.providerFileId)
  const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })
  assert.equal(job.status, 'UNAVAILABLE')
  assert.equal(job.reasonCode, 'UPLOAD_DIGEST_MISMATCH')
  assert.equal(job.sourceSha256, null)
  assert.equal(await acceptVerifiedDigest(file, { digest, pinned }), false)
})

test.skipIf(!database)('a stale source or revoked worker cannot promote pending recovery', async () => {
  const { file, pinned } = await fixture()
  await prisma.file.update({ where: { id: file.id }, data: { providerFileId: 'changed' } })
  assert.equal(await acceptVerifiedDigest(file, { digest, pinned }), false)
  const current = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  await prisma.registeredWorker.update({ where: { id: pinned.workerId }, data: { status: 'revoked' } })
  assert.equal(await acceptVerifiedDigest(current, { digest, pinned }), false)
  assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).contentSha256, null)
  assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, 'WAITING_SOURCE')
})
