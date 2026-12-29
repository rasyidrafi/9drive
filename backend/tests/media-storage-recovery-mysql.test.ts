import { mock, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { S3Client } from '@aws-sdk/client-s3'

// Only a disposable local schema is permitted, never a deployment database.
const database = process.env.MEDIA_STORAGE_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/media_storage_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, {
  DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/media_storage_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const client = new S3Client({ region: 'us-east-1', endpoint: 'https://s3.example.test',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
client.send = (async (command: { input: { Key: string } }) => {
  if (command.input.Key.startsWith('.9drive-private/')) throw new Error('HEAD unavailable')
  return { ContentLength: 123, ContentType: 'image/png', ETag: '"source"' }
}) as typeof client.send
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async () => ({ bucket: 'fixture' }),
  acquireS3Client: () => ({ client, release() {} }),
}))

if (database) test('real MySQL retains a leased job when HEAD fails', async () => {
  const [{ prisma }, { sourceVersion }, { leaseDigest }, { publish }] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/modules/media/version.js'), import('../src/modules/media/types.js'),
    import('../src/modules/media/storage.js'),
  ])
  const user = await prisma.user.create({ data: {
    name: 'Media test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused', role: 'admin',
  } })
  onTestFinished(async () => {
    await prisma.user.delete({ where: { id: user.id } })
    await prisma.$disconnect()
    client.destroy()
  })
  const account = await prisma.connectedAccount.create({ data: {
    userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
  } })
  const file = await prisma.file.create({ data: {
    userId: user.id, connectedAccountId: account.id, provider: 's3', providerFileId: randomUUID(),
    name: 'fixture.png', mimeType: 'image/png', sizeBytes: 123n,
  } })
  const row = await prisma.registeredWorker.create({ data: {
    userId: user.id, name: 'Fixture', status: 'active', grants: [{ task: 'image.thumbnail' }],
    credentialHash: leaseDigest(randomUUID()),
  } })
  const lease = randomUUID()
  const job = await prisma.mediaJob.create({ data: {
    fileId: file.id, userId: user.id, task: 'image.thumbnail', sourceVersion: sourceVersion(file),
    sourceEtag: '"source"', status: 'leased', attempt: 2, workerId: row.id, leaseHash: leaseDigest(lease),
    leaseExpiresAt: new Date(Date.now() + 120_000),
  } })
  const worker = { id: row.id, userId: user.id }
  const access = { worker, id: job.id, lease, bytes: 42, digest: 'ab'.repeat(32) }
  await publish({ ...access, action: 'sign' })
  await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'ARTIFACT_UNVERIFIED' })
  const savedJob = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.equal(savedJob.status, 'leased')
  assert.equal(savedJob.attempt, 2)
  assert.equal(savedJob.outputKey, null)
  assert.equal(savedJob.leaseHash, leaseDigest(lease))
})
