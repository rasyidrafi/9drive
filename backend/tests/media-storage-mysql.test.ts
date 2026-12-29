import { afterEach, describe, mock, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

// Explicit, localhost-only disposable database, never a deployment URL.
const testDatabase = process.env.MEDIA_STORAGE_TEST_DATABASE_URL
if (testDatabase) {
  const url = new URL(testDatabase)
  assert.equal(url.protocol, 'mysql:')
  assert(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/media_storage_test\w*$/)
  assert.equal(url.search, '')
}
process.env.DATABASE_URL = testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/media_storage_test'

const digest = 'ab'.repeat(32)
const bytes = 42
const client = new S3Client({ region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
let head: { ContentLength: number; ContentType: string; ChecksumSHA256?: string; ETag?: string; LastModified?: Date } = { ContentLength: bytes, ContentType: 'image/webp', ETag: '"first"', ChecksumSHA256: Buffer.from(digest, 'hex').toString('base64') }
let onHead: (() => Promise<void>) | undefined
let commands: HeadObjectCommand[] = []
let expectedAccount = ''
let expectedOwner = ''
client.send = (async (command: HeadObjectCommand) => {
  assert.ok(command instanceof HeadObjectCommand, 'publication must not read object bytes')
  if (!command.input.Key?.startsWith('.9drive-private/')) {
    return { ContentLength: 123, ContentType: 'image/png', ETag: '"source"' }
  }
  commands.push(command)
  await onHead?.()
  return head
}) as typeof client.send
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async (account: string, owner: string) => {
    assert.equal(account, expectedAccount)
    assert.equal(owner, expectedOwner)
    return { bucket: 'test-bucket' }
  },
  acquireS3Client: () => ({ client, release: () => {} }),
}))

afterEach(() => {
  onHead = undefined
  commands = []
  head = { ContentLength: bytes, ContentType: 'image/webp', ETag: '"first"', ChecksumSHA256: Buffer.from(digest, 'hex').toString('base64') }
})

async function fixture() {
  const [{ prisma }, { sourceVersion }, { claim }, { publish }] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/modules/media/version.js'),
    import('../src/modules/media/scheduler.js'), import('../src/modules/media/storage.js'),
  ])
  const user = await prisma.user.create({ data: {
    name: 'Media test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused', role: 'admin',
  } })
  onTestFinished(async () => {
    await prisma.user.delete({ where: { id: user.id } })
    await prisma.$disconnect()
  })
  const account = await prisma.connectedAccount.create({ data: {
    userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
  } })
  expectedAccount = account.id
  expectedOwner = user.id
  const file = await prisma.file.create({ data: {
    userId: user.id, connectedAccountId: account.id, provider: 's3', providerFileId: randomUUID(),
    name: 'fixture.png', mimeType: 'image/png', sizeBytes: 123n,
  } })
  const row = await prisma.registeredWorker.create({ data: {
    userId: user.id, name: 'Fixture', status: 'active', grants: [{ task: 'image.thumbnail' }],
    credentialHash: randomUUID(), mediaFailures: 2, mediaCooldownUntil: new Date(Date.now() - 1000),
    mediaHeartbeatAt: new Date(), mediaFormats: ['image/png'], mediaCapacity: 1,
  } })
  const job = await prisma.mediaJob.create({ data: {
    fileId: file.id, userId: user.id, task: 'image.thumbnail', sourceVersion: sourceVersion(file), status: 'queued',
  } })
  const worker = { id: row.id, userId: user.id }
  const claimed = await claim(worker)
  assert.ok(claimed)
  assert.equal(claimed.id, job.id)
  const access = { worker, id: job.id, lease: claimed.lease, bytes, digest }
  await assert.rejects(publish({ ...access, action: 'sign' }), { code: 'MEDIA_LEASE_STALE' })
  // The input ticket normally pins this before the renderer can publish.
  await prisma.mediaJob.update({ where: { id: job.id }, data: { sourceEtag: '"source"' } })
  return { prisma, user, account, file, row, job, publish, access }
}

describe.skipIf(!testDatabase)('direct publication with disposable MySQL', () => {
  test('claims, signs and acknowledges only verified S3 metadata', async () => {
    const { prisma, job, row, publish, access } = await fixture()
    const signed = await publish({ ...access, action: 'sign' })
    assert.ok(signed && 'headers' in signed)
    assert.equal(signed.headers['content-length'], String(bytes))
    assert.equal(signed.headers['x-amz-checksum-sha256'], Buffer.from(digest, 'hex').toString('base64'))
    assert.equal(commands.length, 0)
    await publish({ ...access, action: 'ack' })
    assert.equal(commands.length, 1)
    assert.equal(commands[0].input.ChecksumMode, 'ENABLED')
    assert.match(commands[0].input.Key!, new RegExp(`^\\.9drive-private/thumb/${job.id}/[a-f0-9]{64}/${digest}\\.webp$`))
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(saved.status, 'completed')
    assert.equal(saved.outputKey, commands[0].input.Key)
    assert.equal(Number(saved.outputBytes), bytes)
    assert.equal(saved.leaseHash, null)
    const worker = await prisma.registeredWorker.findUniqueOrThrow({ where: { id: row.id } })
    assert.equal(worker.mediaFailures, 0)
    assert.equal(worker.mediaCooldownUntil, null)
    await assert.rejects(publish({ ...access, action: 'ack' }))
  }, 30_000)

  test('requires worker readback pinned to the current ETag if HEAD omits the checksum', async () => {
    const { prisma, job, publish, access } = await fixture()
    head = { ContentLength: bytes, ContentType: 'image/webp', ETag: '"first"' }
    await publish({ ...access, action: 'sign' })
    const ticket = await publish({ ...access, action: 'ack' })
    assert.ok(ticket && 'etag' in ticket)
    assert.equal(ticket.etag, head.ETag)
    assert.ok(new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')?.split(';').includes('if-match'))
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
    head.ETag = '"second"'
    await assert.rejects(publish({ ...access, action: 'ack', verifiedEtag: ticket.etag }), { code: 'ARTIFACT_MISMATCH' })
    const next = await publish({ ...access, action: 'ack' })
    assert.ok(next && 'etag' in next)
    await publish({ ...access, action: 'ack', verifiedEtag: next.etag })
    const finished = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(finished.status, 'completed')
    const row = await prisma.privateArtifact.findFirstOrThrow({ where: { fileId: finished.fileId } })
    assert.equal(row.verifiedEtag, '"second"')
  }, 30_000)

  test('delivery pins the verified timestamp after ETag loss and still rejects changed or unpublished generations', async () => {
    const { prisma, job, publish, access } = await fixture()
    const { signArtifactGet } = await import('../src/modules/s3/direct-artifact.js')
    const { thumbnailArtifact } = await import('../src/modules/media/artifact.js')
    head.LastModified = new Date('2024-06-01T12:00:00Z')
    await publish({ ...access, action: 'sign' })
    head.ETag = '""'
    await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'DIRECT_STORAGE_UNSUPPORTED' })
    head.ETag = '"first"'
    await publish({ ...access, action: 'ack' })
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id }, include: { file: true } })
    const artifact = thumbnailArtifact(saved)
    assert.ok(artifact)
    head.ETag = '""'
    assert.equal(new URL(await signArtifactGet(saved.file, artifact)).protocol, 'https:')
    head.LastModified = new Date('2024-06-01T12:00:01Z')
    await assert.rejects(signArtifactGet(saved.file, artifact), { code: 'ARTIFACT_STALE' })
    delete head.LastModified
    await assert.rejects(signArtifactGet(saved.file, artifact), { code: 'ARTIFACT_STALE' })
  }, 30_000)

  test('keeps a completed thumbnail pending while the worker verifies its missing storage date', async () => {
    const { prisma, file, job, publish, access } = await fixture()
    const { getThumbnail } = await import('../src/modules/media/delivery.js')
    const { signArtifactGet } = await import('../src/modules/s3/direct-artifact.js')
    const { thumbnailArtifact } = await import('../src/modules/media/artifact.js')
    await publish({ ...access, action: 'sign' })
    await publish({ ...access, action: 'ack' })
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    const artifact = thumbnailArtifact(saved)
    assert.ok(artifact)
    const where = { fileId: file.id, objectKey: artifact.key }
    await prisma.privateArtifact.updateMany({ where, data: { verifyAfter: new Date() } })
    head.ETag = '""'
    head.LastModified = new Date('2024-06-01T12:00:00Z')
    await assert.rejects(signArtifactGet(file, artifact), { code: 'ARTIFACT_VERIFYING' })
    assert.equal(await getThumbnail(file, { snapshot: saved }), null)
    const current = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(current.status, 'completed')
    assert.equal(current.outputKey, saved.outputKey)
    head.ETag = '"changed"'
    await assert.rejects(signArtifactGet(file, artifact), { code: 'ARTIFACT_STALE' })
    head.ETag = '""'
    await prisma.privateArtifact.updateMany({ where, data: { verifiedVersion: 'other' } })
    await assert.rejects(signArtifactGet(file, artifact), { code: 'ARTIFACT_STALE' })
    await prisma.privateArtifact.updateMany({ where, data: { verifiedVersion: null, verifyAfter: null, verifiedModifiedAt: head.LastModified } })
    assert.equal(new URL((await getThumbnail(file, { snapshot: saved }))!).protocol, 'https:')
  }, 30_000)

  test('rejects mismatched digests without completing the job', async () => {
    const { prisma, job, publish, access } = await fixture()
    await publish({ ...access, action: 'sign' })
    head.ChecksumSHA256 = Buffer.from('cd'.repeat(32), 'hex').toString('base64')
    await assert.rejects(publish({ ...access, action: 'ack' }), /metadata mismatch/)
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
    await assert.rejects(publish({ ...access, action: 'sign', digest: 'invalid' }), { code: 'MEDIA_INVALID_RESULT' })
  }, 30_000)

  test('rejects revoked worker or disabled owner during S3 verification', async () => {
    const { prisma, user, row, job, publish, access } = await fixture()
    await publish({ ...access, action: 'sign' })
    onHead = async () => { await prisma.registeredWorker.update({ where: { id: row.id }, data: { status: 'revoked' } }) }
    await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'MEDIA_AUTH_INVALID' })
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
    await prisma.registeredWorker.update({ where: { id: row.id }, data: { status: 'active' } })
    onHead = async () => { await prisma.user.update({ where: { id: user.id }, data: { status: 'disabled' } }) }
    await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'MEDIA_AUTH_INVALID' })
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
  }, 30_000)

  test('rejects a changed file or stale lease during S3 verification', async () => {
    const { prisma, user, file, job, publish, access } = await fixture()
    await publish({ ...access, action: 'sign' })
    onHead = async () => { await prisma.file.update({ where: { id: file.id }, data: { providerFileId: randomUUID() } }) }
    await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'MEDIA_SOURCE_CHANGED' })
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
    await prisma.file.update({ where: { id: file.id }, data: { providerFileId: file.providerFileId } })
    const replacementAccount = await prisma.connectedAccount.create({ data: {
      userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
    } })
    onHead = async () => { await prisma.file.update({ where: { id: file.id }, data: { connectedAccountId: replacementAccount.id } }) }
    await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'MEDIA_SOURCE_CHANGED' })
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
    await prisma.file.update({ where: { id: file.id }, data: { connectedAccountId: file.connectedAccountId } })
    onHead = async () => { await prisma.mediaJob.update({ where: { id: job.id }, data: { leaseHash: 'stale' } }) }
    await assert.rejects(publish({ ...access, action: 'ack' }), { code: 'LEASE_STALE' })
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).outputKey, null)
  }, 30_000)
})
