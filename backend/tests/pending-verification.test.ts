import { afterAll, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'

const database = process.env.TRANSFER_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/transfer_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/transfer_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = await import('../src/config/prisma.js')
const { acceptVerifiedDigest } = await import('../src/modules/uploads/content-verification.js')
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
    pendingSha256: digest, verifyAfter: new Date(Date.now() + 60_000) } })
  const worker = await prisma.registeredWorker.create({ data: { userId: owner.id, name: 'fixture', status: 'active',
    grants: [], credentialHash: 'credential', processingGrants: ['image.rendition'] } })
  const oldWorker = process.env.TRANSFER_REMOTE_WORKER_ID
  const oldTasks = process.env.TRANSFER_REMOTE_TASKS
  process.env.TRANSFER_REMOTE_WORKER_ID = worker.id
  process.env.TRANSFER_REMOTE_TASKS = 'image.transfer'
  onTestFinished(() => {
    if (oldWorker === undefined) delete process.env.TRANSFER_REMOTE_WORKER_ID
    else process.env.TRANSFER_REMOTE_WORKER_ID = oldWorker
    if (oldTasks === undefined) delete process.env.TRANSFER_REMOTE_TASKS
    else process.env.TRANSFER_REMOTE_TASKS = oldTasks
  })
  return { file, pinned: { workerId: worker.id, ownerId: owner.id, credentialHash: 'credential', tasks: ['image.transfer'] } }
}


test.skipIf(!database)('verified digest confirms the pending upload', async () => {
  const { file, pinned } = await fixture()
  assert.equal(await acceptVerifiedDigest(file, { digest, pinned }), true)
  const updated = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  assert.equal(updated.contentSha256, digest)
  assert.equal(updated.pendingSha256, null)
})

test.skipIf(!database)('worker digest isolates a mismatched original', async () => {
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
  assert.equal(await acceptVerifiedDigest(file, { digest, pinned }), false)
})

test.skipIf(!database)('a stale source or revoked worker cannot confirm pending content', async () => {
  const { file, pinned } = await fixture()
  await prisma.file.update({ where: { id: file.id }, data: { providerFileId: 'changed' } })
  assert.equal(await acceptVerifiedDigest(file, { digest, pinned }), false)
  const current = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  await prisma.registeredWorker.update({ where: { id: pinned.workerId }, data: { status: 'revoked' } })
  assert.equal(await acceptVerifiedDigest(current, { digest, pinned }), false)
  assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).contentSha256, null)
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

test.skipIf(!database)('a dated file checksum admits publication re-verification against a strong output ETag', async () => {
  const { requestPublicationCheck, acceptPublicationCheck } = await import('../src/modules/renditions/publication-check.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { file, pinned } = await fixture()
  const where = { id: file.id }
  // WHY: The publication HEAD already returned "" (stored as the dated pin on
  // the file) while the job proof kept the strong ETag from the PUT.
  const next = { ...file, mimeType: 'image/webp', checksum: `modified:1000:${digest}` }
  const version = sourceVersion(next)
  const published = await prisma.file.update({ where, data: {
    mimeType: next.mimeType, checksum: next.checksum, compressedVersion: version,
    contentSha256: digest, pendingSha256: null, verifyAfter: null,
  } })
  const output = await prisma.compressionJob.create({ data: {
    userId: file.userId, fileId: file.id, task: 'image.compress', status: 'completed', mode: 'replace',
    sourceVersion: sourceVersion(file), originalBytes: 1000n, mimeType: file.mimeType,
    outputBytes: file.sizeBytes, outputMime: published.mimeType, objectId: file.providerFileId, sha256: digest,
    outputEtag: '"strong"', outputModifiedAt: new Date(1000),
  } })
  await prisma.mediaJob.create({ data: { userId: file.userId, fileId: file.id, task: 'image.thumbnail',
    sourceVersion: version, status: 'failed', errorCode: 'INPUT_UNAVAILABLE', attempt: 3 } })
  await requestPublicationCheck(published, '"other"')
  assert.equal((await prisma.file.findUniqueOrThrow({ where })).verifyAfter, null)
  await requestPublicationCheck(published, '""')
  assert.ok((await prisma.file.findUniqueOrThrow({ where })).verifyAfter)
  const claim = () => prisma.file.update({ where, data: { verifyAfter: new Date(Date.now() + 60000) } })
  assert.equal(await acceptPublicationCheck(await claim(), { pinned, digest,
    generation: { etag: '"other"', mime: 'application/octet-stream', version: null, modifiedMs: 2000 },
    detectedType: 'image/webp' }), true)
  assert.equal((await prisma.file.findUniqueOrThrow({ where })).storageMimeType, null)
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: output.id } })).outputModifiedAt?.getTime(), 1000)
  assert.equal(await acceptPublicationCheck(await claim(), { pinned, digest,
    generation: { etag: '""', mime: 'application/octet-stream', version: null, modifiedMs: 2000 },
    detectedType: 'image/webp' }), true)
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: output.id } })).outputModifiedAt?.getTime(), 2000)
  const job = await prisma.mediaJob.findFirstOrThrow({ where: { fileId: file.id } })
  assert.equal(job.status, 'queued')
  assert.equal(job.errorCode, null)
  assert.equal(job.attempt, 0)
  const refreshed = await prisma.file.findUniqueOrThrow({ where })
  await requestPublicationCheck(refreshed, '"strong"')
  assert.ok((await prisma.file.findUniqueOrThrow({ where })).verifyAfter)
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
  const deadline = new Date(Date.now() + 60000)
  const next = () => claimOutputCheck({ userId: file.userId, deadline, kind: 'private' })
  assert.equal(await claimOutputCheck({ userId: 'another-owner', deadline, kind: 'private' }), undefined)
  const generation = { version: null, etag: '""', modifiedMs: 2000, mime: 'image/webp' }
  for (const result of [{ digest: '0'.repeat(64), generation }, { digest, generation: { ...generation, etag: '"other"' } },
    { digest, generation: { ...generation, version: 'changed' } }]) {
    const check = await next()
    assert.ok(check)
    assert.equal(await next(), undefined)
    assert.equal(await finishOutputCheck(check, { deadline, proof: { pinned, ...result } }), true)
    assert.equal((await prisma.privateArtifact.findUniqueOrThrow({ where })).verifiedModifiedAt, null)
    await prisma.privateArtifact.update({ where, data: { verifyAfter: new Date(1) } })
  }
  const check = await next()
  assert.ok(check)
  assert.equal(await finishOutputCheck(check, { deadline, proof: { digest, generation, pinned: { ...pinned, workerId: 'revoked' } } }), false)
  assert.equal(await finishOutputCheck(check, { deadline, proof: { digest, generation, pinned } }), true)
  assert.equal(await finishOutputCheck(check, { deadline, proof: { digest, generation, pinned } }), false)
  assert.equal((await prisma.privateArtifact.findUniqueOrThrow({ where })).verifiedModifiedAt?.getTime(), generation.modifiedMs)
})
