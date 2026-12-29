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

test.skipIf(!database)('refreshes a compressed source only after matching worker evidence and requeues its missing frames', async () => {
  const { requestPublicationCheck, acceptPublicationCheck } = await import('../src/modules/renditions/publication-check.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { file, pinned } = await fixture()
  const where = { id: file.id }
  const next = { ...file, mimeType: 'image/webp', checksum: '"strong"' }
  const version = sourceVersion(next)
  const published = await prisma.file.update({ where, data: {
    mimeType: next.mimeType, checksum: next.checksum, compressedVersion: version,
    contentSha256: digest, pendingSha256: null, verifyAfter: null,
  } })
  const output = await prisma.compressionJob.create({ data: {
    userId: file.userId, fileId: file.id, task: 'image.compress', status: 'completed', mode: 'replace',
    sourceVersion: sourceVersion(file), originalBytes: 1000n, mimeType: file.mimeType,
    outputBytes: file.sizeBytes, outputMime: published.mimeType, objectId: file.providerFileId, sha256: digest,
    outputEtag: next.checksum, outputModifiedAt: new Date(1000),
  } })
  const override = await prisma.thumbnailOverride.create({ data: { fileId: file.id, requestId: 'd'.repeat(64),
    requestStatus: 'failed', requestTimestampMs: 500, requestX: 0.5, requestY: 0.5, requestSource: version, attempts: 3 } })
  await requestPublicationCheck(published, '"other"')
  assert.equal((await prisma.file.findUniqueOrThrow({ where })).verifyAfter, null)
  await requestPublicationCheck(published, '""')
  assert.ok((await prisma.file.findUniqueOrThrow({ where })).verifyAfter)
  const generation = { etag: '""', mime: 'application/octet-stream', version: null, modifiedMs: 2000 }
  const claim = () => prisma.file.update({ where, data: { verifyAfter: new Date(Date.now() + 60000) } })
  const grant = { digest, generation, pinned, detectedType: 'image/webp' as const }
  for (const wrong of [{ digest: '0'.repeat(64) }, { detectedType: 'image/jpeg' as const },
    { generation: { ...generation, etag: '"other"' } }]) {
    assert.equal(await acceptPublicationCheck(await claim(), { ...grant, ...wrong }), true)
    assert.equal((await prisma.file.findUniqueOrThrow({ where })).storageMimeType, null)
    assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: output.id } })).outputModifiedAt?.getTime(), 1000)
  }
  const leased = await claim()
  assert.equal(await acceptPublicationCheck(leased, { ...grant, pinned: { ...pinned, ownerId: 'other' } }), false)
  assert.equal(await acceptPublicationCheck(leased, grant), true)
  assert.equal(await acceptPublicationCheck(leased, grant), false)
  const refreshed = await prisma.file.findUniqueOrThrow({ where })
  assert.equal(refreshed.storageMimeType, generation.mime)
  assert.equal(sourceVersion(refreshed), version)
  assert.equal(refreshed.contentSha256, digest)
  assert.equal(refreshed.verifyAfter, null)
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: output.id } })).outputModifiedAt?.getTime(), 2000)
  const queued = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.equal(queued.requestId, override.requestId)
  assert.equal(queued.requestStatus, 'queued')
})

test.skipIf(!database)('only the owning trusted verifier can bind an existing private thumbnail to a storage time', async () => {
  const { claimOutputCheck, finishOutputCheck } = await import('../src/modules/uploads/output-verification.js')
  const { file, pinned } = await fixture()
  const updated = await prisma.file.update({ where: { id: file.id }, data: { contentSha256: digest, pendingSha256: null, verifyAfter: null } })
  const key = `.9drive-private/thumb/${randomUUID()}/${'1'.repeat(64)}/${digest}.webp`
  const row = await prisma.privateArtifact.create({ data: { fileId: updated.id, userId: file.userId, accountId: file.connectedAccountId,
    objectKey: key, digest, bytes: 27n, verifiedEtag: '"strong"', verifyAfter: new Date(1) } })
  const where = { id: row.id }
  onTestFinished(async () => { await prisma.privateArtifact.deleteMany({ where }) })
  const next = () => claimOutputCheck(file.userId, new Date(Date.now() + 60000))
  assert.equal(await claimOutputCheck('another-owner', new Date()), undefined)
  const generation = { version: null, etag: '""', modifiedMs: 2000, mime: 'image/webp' }
  for (const result of [{ digest: '0'.repeat(64), generation }, { digest, generation: { ...generation, etag: '"other"' } },
    { digest, generation: { ...generation, version: 'changed' } }]) {
    const check = await next()
    assert.ok(check)
    assert.equal(await next(), undefined)
    assert.equal(await finishOutputCheck(check, { pinned, ...result }), true)
    assert.equal((await prisma.privateArtifact.findUniqueOrThrow({ where })).verifiedModifiedAt, null)
    await prisma.privateArtifact.update({ where, data: { verifyAfter: new Date(1) } })
  }
  const check = await next()
  assert.ok(check)
  assert.equal(await finishOutputCheck(check, { digest, generation, pinned: { ...pinned, workerId: 'revoked' } }), false)
  assert.equal(await finishOutputCheck(check, { digest, generation, pinned }), true)
  assert.equal(await finishOutputCheck(check, { digest, generation, pinned }), false)
  assert.equal((await prisma.privateArtifact.findUniqueOrThrow({ where })).verifiedModifiedAt?.getTime(), generation.modifiedMs)
})

test.skipIf(!database)('existing recovery artifacts must match the current source and committed recovery publication', async () => {
  const { claimOutputCheck, finishOutputCheck } = await import('../src/modules/uploads/output-verification.js')
  const { recoveryObjectKey } = await import('../src/modules/recovery/direct-key.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { file, pinned } = await fixture()
  const current = await prisma.file.update({ where: { id: file.id }, data: { contentSha256: digest, pendingSha256: null, verifyAfter: null } })
  const artifactKey = 'a'.repeat(64)
  const outputDigest = 'b'.repeat(64)
  const objectKey = recoveryObjectKey(current, artifactKey)
  const row = await prisma.privateArtifact.create({ data: { fileId: file.id, userId: file.userId, accountId: file.connectedAccountId,
    objectKey, digest: outputDigest, bytes: 12n, verifiedEtag: '"strong"', verifyAfter: new Date(1) } })
  const where = { id: row.id }
  onTestFinished(async () => { await prisma.privateArtifact.deleteMany({ where }) })
  const claim = () => claimOutputCheck(file.userId, new Date(Date.now() + 60000))
  assert.equal(await claim(), undefined)
  await prisma.mediaRecoveryJob.updateMany({ where: { fileId: file.id }, data: {
    sourceVersion: sourceVersion(current), sourceSha256: digest, status: 'READY', outcome: 'REPAIRED',
    artifactKey, outputDigest, outputBytes: 12n, outputMime: 'video/mp4',
  } })
  await prisma.privateArtifact.update({ where, data: { verifyAfter: new Date(1) } })
  const check = await claim()
  assert.ok(check)
  assert.equal(check.key, objectKey)
  assert.equal(check.mime, 'video/mp4')
  const generation = { version: null, etag: '""', modifiedMs: 2000, mime: 'video/mp4' }
  assert.equal(await finishOutputCheck(check, { digest: outputDigest, generation, pinned }), true)
  assert.equal((await prisma.privateArtifact.findUniqueOrThrow({ where })).verifiedModifiedAt?.getTime(), generation.modifiedMs)
})
