import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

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

test.skipIf(!database)('real MySQL postpones a fenced storage failure without spending an attempt', async () => {
  const [{ prisma }, { sourceVersion }, { leaseDigest }, { publish }, { fail }] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/modules/media/version.js'), import('../src/modules/media/types.js'),
    import('../src/modules/media/storage.js'), import('../src/modules/media/scheduler.js'),
  ])
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'media-recovery-mysql-'))
  const saved = process.env.MEDIA_OUTPUT_DIR
  process.env.MEDIA_OUTPUT_DIR = dir
  const user = await prisma.user.create({ data: {
    name: 'Media test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused', role: 'admin',
  } })
  onTestFinished(async () => {
    await prisma.user.delete({ where: { id: user.id } })
    await prisma.$disconnect()
    if (saved === undefined) delete process.env.MEDIA_OUTPUT_DIR
    else process.env.MEDIA_OUTPUT_DIR = saved
    await fs.rm(dir, { recursive: true, force: true })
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
    status: 'leased', attempt: 2, workerId: row.id, leaseHash: leaseDigest(lease),
    leaseExpiresAt: new Date(Date.now() + 120_000),
  } })
  const worker = { id: row.id, userId: user.id }
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).webp().toBuffer()
  spyOn(fs, 'statfs').mockImplementation((async () => ({ bsize: 4096n, bavail: 0n, files: 100n, ffree: 100n })) as any)
  const [{ ts: before }] = await prisma.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  await assert.rejects(publish({ worker, id: job.id, lease, data: image }), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  const savedJob = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.equal(savedJob.status, 'queued')
  assert.equal(savedJob.attempt, 1)
  assert.equal(savedJob.outputKey, null)
  assert.equal(savedJob.leaseHash, null)
  assert.equal(savedJob.errorCode, 'STORAGE_UNAVAILABLE')
  assert.ok(savedJob.availableAt.getTime() >= before.getTime() + 60_000)
  await assert.rejects(fail({ worker, id: job.id, lease, code: 'RESULT_FAILED' }), { status: 409 })
  assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'queued')
})

afterEach(() => { mock.restore() })
