import { test, spyOn, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { S3Client, HeadObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3'

const database = process.env.COMPRESSION_PROOF_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.pathname, '/compression_proof_test')
}
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/compression_proof_test',
  JWT_ACCESS_SECRET: randomUUID(), TOKEN_ENCRYPTION_KEY: randomUUID(), FRONTEND_URL: 'http://localhost' })

test.skipIf(!database)('verified recovered compression is retained automatically and stale or unauthorized proofs fail', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { handoffValidated, validationFingerprint } = await import('../src/modules/compression/worker-proof.js')
  const { directTransfer } = await import('../src/modules/compression/direct.js')
  const { syncS3Quota } = await import('../src/modules/s3/s3.service.js')
  const { reserveSpace } = await import('../src/modules/compression/transfer.js')
  const { queueManual } = await import('../src/modules/compression/queue.js')
  const { enqueueArchive } = await import('../src/modules/archive/metadata.js')
  const { includeFile, inspectOutput, inspectOutputForRead } = await import('../src/modules/compression/provider.js')
  const user = await prisma.user.create({ data: { name: 'fixture', email: `${randomUUID()}@example.invalid`, passwordHash: 'unused' } })
  const userId = user.id
  onTestFinished(async () => {
    await prisma.compressionObject.deleteMany({ where: { userId } })
    await prisma.user.delete({ where: { id: userId } })
    await prisma.$disconnect()
  })
  const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [] } })
  await prisma.storageAccount.create({ data: { connectedAccountId: account.id, totalBytes: 4000n, usedBytes: 2000n, availableBytes: 2000n } })
  await prisma.s3StorageConfig.create({ data: { userId, quotaBytes: 4000n, connectedAccountId: account.id, name: 'fixture', bucket: 'fixture', region: 'us-east-1',
    endpoint: 'https://storage.invalid', accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') } })
  const proof = { repaired: true, normalized: false, sourceDigest: 'a'.repeat(64), outputDigest: 'b'.repeat(64), credentialHash: 'c'.repeat(64) }
  const worker = await prisma.registeredWorker.create({ data: { name: 'fixture', userId, credentialHash: proof.credentialHash,
    grants: [], compressionGrants: ['image.compress'], status: 'active' } })
  const file = await prisma.file.create({ data: { userId, name: 'damaged.png', provider: 's3', providerFileId: 'source', connectedAccountId: account.id,
    mimeType: 'image/png', sizeBytes: 2000n, checksum: '"source"', contentSha256: proof.sourceDigest } })
  const job = await prisma.compressionJob.create({ data: { userId, fileId: file.id, workerId: worker.id, task: 'image.compress',
    status: 'leased', mode: 'review', originalBytes: file.sizeBytes, mimeType: file.mimeType, sourceVersion: sourceVersion(file),
    sourceEtag: '"source"', objectId: 'output', outputBytes: 1000n, outputMime: 'image/webp', sha256: proof.outputDigest,
    leaseHash: 'd'.repeat(64), leaseExpiresAt: new Date(Date.now() + 60000) }, include: includeFile })
  await prisma.compressionObject.create({ data: { userId, accountId: account.id, jobId: job.id, objectId: 'output', bytes: 1000n,
    state: 'uploading', etag: '"output"', session: encryptText(JSON.stringify({ id: 'output', upload: 'fixture', offset: '1000', parts: ['etag'] })) } })
  const stamped = new Date('2024-06-01T12:00:00Z')
  let lastModified = stamped
  let outputTag = '"output"'
  const heads = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand | ListObjectsV2Command) => {
    if (command instanceof ListObjectsV2Command) return { Contents: [{ Key: 'source', Size: 2000 }, { Key: 'output', Size: 1000 }] }
    assert.ok(command instanceof HeadObjectCommand)
    const source = command.input.Key === 'source'
    return { $metadata: { httpStatusCode: 200 }, ETag: source ? '"source"' : outputTag, LastModified: lastModified,
      ContentLength: source ? 2000 : 1000, ContentType: source ? 'image/png' : 'image/webp' }
  })
  onTestFinished(() => heads.mockRestore())
  const ticket = await directTransfer(job, { action: 'verify' })
  assert.ok(typeof ticket.url === 'string' && new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')?.includes('if-match'))
  await assert.rejects(handoffValidated(job, { ...proof, credentialHash: 'e'.repeat(64) }))
  await assert.rejects(handoffValidated(job, { ...proof, sourceDigest: 'e'.repeat(64) }))
  await assert.rejects(handoffValidated({ ...job, leaseHash: 'e'.repeat(64) }, proof))
  assert.equal((await syncS3Quota(account.id)).usedBytes, 2000n, 'exclude the uploading object while it has a reservation')
  await handoffValidated(job, proof)
  assert.equal((await prisma.compressionObject.findFirstOrThrow({ where: { jobId: job.id } })).state, 'retained')
  const storage = await prisma.storageAccount.findUniqueOrThrow({ where: { connectedAccountId: account.id } })
  assert.equal(storage.usedBytes, 3000n)
  assert.equal(storage.availableBytes, 1000n)
  assert.equal((await syncS3Quota(account.id)).availableBytes, 1000n)
  assert.ok(await prisma.compressionQuotaRefresh.findUnique({ where: { accountId: account.id } }))
  await prisma.$transaction(tx => reserveSpace(tx, { accountId: account.id, size: 1000n }))
  await assert.rejects(prisma.$transaction(tx => reserveSpace(tx, { accountId: account.id, size: 1001n })), { code: 'INSUFFICIENT_STORAGE' })
  const saved = await prisma.compressionJob.findUniqueOrThrow({ where: { id: job.id }, include: includeFile })
  assert.equal(saved.status, 'completed')
  assert.equal(saved.mode, 'derivative')
  assert.equal(saved.outputModifiedAt?.getTime(), stamped.getTime())
  outputTag = '""'
  assert.equal((await inspectOutputForRead(saved)).size, 1000n)
  await assert.rejects(inspectOutput(saved))
  lastModified = new Date(stamped.getTime() + 1000)
  await assert.rejects(inspectOutputForRead(saved))
  lastModified = stamped
  outputTag = '"changed"'
  await assert.rejects(inspectOutputForRead(saved))
  outputTag = '"output"'
  assert.equal(saved.expiresAt, null)
  assert.equal(saved.file.providerFileId, 'source')
  assert.equal(saved.file.contentSha256, proof.sourceDigest)
  assert.equal(saved.workerProof, validationFingerprint(saved, '"output"'))
  await assert.rejects(handoffValidated(job, proof))
  assert.equal((await prisma.storageAccount.findUniqueOrThrow({ where: { connectedAccountId: account.id } })).usedBytes, 3000n)

  const old = await prisma.file.create({ data: { userId, name: 'old.mp4', provider: 's3', providerFileId: 'old', connectedAccountId: account.id,
    mimeType: 'application/octet-stream', sizeBytes: 50n } })
  assert.equal(old.verifyAfter, null)
  const fileIds = [old.id]
  assert.equal((await queueManual({ userId, fileIds, folderIds: [], expectedMode: 'review' })).queued, 1)
  const where = { id: old.id }
  assert.ok((await prisma.file.findUniqueOrThrow({ where })).verifyAfter)
  const liveLease = new Date(Date.now() + 60000)
  await prisma.file.update({ where, data: { verifyAfter: liveLease } })
  await enqueueArchive(userId, fileIds)
  assert.equal((await prisma.file.findUniqueOrThrow({ where })).verifyAfter?.getTime(), liveLease.getTime())
  await prisma.file.update({ where, data: { verifyAfter: null } })
  await enqueueArchive(userId, fileIds)
  assert.ok((await prisma.file.findUniqueOrThrow({ where })).verifyAfter)
})
