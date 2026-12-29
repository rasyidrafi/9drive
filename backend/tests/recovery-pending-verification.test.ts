import { afterAll, afterEach, onTestFinished, spyOn, test, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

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
const { encryptText } = await import('../src/utils/crypto.js')
const { verifyFileContent } = await import('../src/modules/uploads/content-verification.js')
const { enqueueRecoveryInTransaction } = await import('../src/modules/recovery/job.js')
const original = Buffer.from('stored bytes')
const digest = createHash('sha256').update(original).digest('hex')
afterAll(async () => { await prisma.$disconnect() })
afterEach(() => { mock.restore() })

async function fixture() {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  onTestFinished(async () => { await prisma.user.delete({ where: { id: owner.id } }) })
  const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
    providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
  const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
    providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: BigInt(original.length),
    pendingSha256: digest, verifyAfter: new Date() } })
  await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
  const old = prisma.s3StorageConfig.findFirstOrThrow
  const secret = encryptText('test-only')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ connectedAccountId: account.id, bucket: 'test',
    region: 'us-east-1', endpoint: null, forcePathStyle: false, accessKeyIdEncrypted: secret, secretAccessKeyEncrypted: secret }))
  onTestFinished(() => { Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', old) })
  return file
}

function gateway(options: { etag?: string; bytes?: Buffer; mutateGeneration?: boolean; size?: number }) {
  let heads = 0
  const seen: string[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      seen.push('HEAD'); heads++
      return { ContentLength: options.size ?? original.length, ContentType: 'application/octet-stream', ETag: options.etag,
        VersionId: options.mutateGeneration && heads > 1 ? 'changed' : 'version-1',
        LastModified: new Date('2025-01-01T00:00:00Z'), $metadata: { httpStatusCode: 200 } }
    }
    assert.ok(command instanceof GetObjectCommand)
    seen.push('GET')
    assert.equal(command.input.IfMatch, undefined)
    assert.equal(command.input.Range, undefined)
    return { Body: Readable.from([options.bytes ?? original]), ContentLength: original.length,
      $metadata: { httpStatusCode: 200 } }
  })
  return seen
}

for (const etag of [undefined, '""', 'W/"weak"']) {
  test.skipIf(!database)(`pending digest verifies unconditionally with ${etag ?? 'absent'} ETag and queues recovery`, async () => {
    const file = await fixture()
    const calls = gateway({ etag })
    await verifyFileContent(file, new AbortController().signal)
    assert.deepEqual(calls, ['HEAD', 'GET', 'HEAD'])
    const updated = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
    assert.equal(updated.contentSha256, digest)
    assert.equal(updated.pendingSha256, null)
    const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })
    assert.equal(job.status, 'QUEUED')
    assert.equal(job.sourceSha256, digest)
  })
}

test.skipIf(!database)('missing ETag without a pending digest never reads or publishes bytes', async () => {
  const initial = await fixture()
  const file = await prisma.file.update({ where: { id: initial.id }, data: { pendingSha256: null } })
  const calls = gateway({})
  await assert.rejects(verifyFileContent(file, new AbortController().signal), /could not be verified/)
  assert.deepEqual(calls, ['HEAD'])
  assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).contentSha256, null)
  assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, 'WAITING_SOURCE')
})

for (const [label, options] of [
  ['changed bytes', { bytes: Buffer.alloc(original.length) }],
  ['changed generation', { mutateGeneration: true }],
  ['mismatched object size', { size: original.length + 1 }],
] as const) {
  test.skipIf(!database)(`${label} never promotes pending recovery`, async () => {
    const file = await fixture()
    gateway(options)
    await assert.rejects(verifyFileContent(file, new AbortController().signal), /could not be verified/)
    const updated = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
    assert.equal(updated.contentSha256, null)
    assert.equal(updated.pendingSha256, digest)
    assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, 'WAITING_SOURCE')
  })
}
