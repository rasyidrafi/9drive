import { mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const client = new S3Client({ region: 'us-east-1', endpoint: 'https://s3.example.test',
  credentials: { accessKeyId: 'test', secretAccessKey: 'test' } })
let head: () => Promise<Record<string, unknown>> = async () => { throw new Error('HEAD unavailable') }
client.middlewareStack.add(() => async () => ({ response: {}, output: { $metadata: {}, ...await head() } }),
  { step: 'initialize', name: 'fixtureHead' })
let connected = true
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async () => {
    if (!connected) throw new Error('account not connected')
    return { bucket: 'fixture' }
  },
  acquireS3Client: () => ({ client, release() {} }),
}))

const { prisma } = await import('../src/config/prisma.js')
const { sourceVersion } = await import('../src/modules/media/version.js')
const { leaseDigest } = await import('../src/modules/media/types.js')
const mediaInput = await import('../src/modules/media/input.js')
const { publish } = await import('../src/modules/media/storage.js')

function fixture() {
  const userId = randomUUID()
  const file = { id: randomUUID(), userId, connectedAccountId: randomUUID(), provider: 's3',
    providerFileId: 'fixture', checksum: null, sizeBytes: 123n, mimeType: 'image/png', storageMimeType: null, status: 'active', deletedAt: null }
  const worker = { id: randomUUID(), userId }
  const lease = randomUUID()
  const clock = new Date()
  const job = { id: randomUUID(), fileId: file.id, userId, task: 'image.thumbnail', sourceVersion: sourceVersion(file),
    profileVersion: 1, status: 'leased', sourceEtag: '"source"', workerId: worker.id, leaseHash: leaseDigest(lease),
    leaseExpiresAt: new Date(clock.getTime() + 60_000), file }
  let writes = 0
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => sql.join('?').includes('UTC_TIMESTAMP') ? [{ ts: clock }] : [{ id: 'locked' }],
    $executeRaw: async () => { writes++; return 1 },
    mediaJob: { findUnique: async () => job },
    registeredWorker: { findFirst: async () => ({ grants: [{ task: 'image.thumbnail' }], credentialHash: 'fixture' }),
      update: async () => ({}) },
  }
  const sourceSpy = spyOn(mediaInput, 'verifyMediaSource').mockImplementation(async () => {
    if (!connected) throw new Error('account not connected')
  })
  onTestFinished(() => sourceSpy.mockRestore())
  const mark = Reflect.get(prisma.privateArtifact, 'updateMany')
  Reflect.set(prisma.privateArtifact, 'updateMany', async () => ({ count: 1 }))
  onTestFinished(() => Reflect.set(prisma.privateArtifact, 'updateMany', mark))
  const saved = Reflect.get(prisma, '$transaction')
  Reflect.set(prisma, '$transaction', async (run: (value: typeof tx) => Promise<unknown>) => run(tx))
  onTestFinished(() => Reflect.set(prisma, '$transaction', saved))
  return { job, worker, lease, writes: () => writes }
}

const digest = 'ab'.repeat(32)
const checksum = Buffer.from(digest, 'hex').toString('base64')

test('failed HEAD, checksum mismatch, and disconnected accounts do not publish or touch disk', async () => {
  const f = fixture()
  let diskWrites = 0
  const diskSpy = spyOn(fs, 'writeFile').mockImplementation(async () => { diskWrites++; throw new Error('unexpected disk write') })
  onTestFinished(() => { diskSpy.mockRestore(); connected = true; head = async () => { throw new Error('HEAD unavailable') } })
  const ack = () => publish({ worker: f.worker, id: f.job.id, lease: f.lease, action: 'ack', bytes: 42, digest })
  await assert.rejects(ack(), { status: 502, code: 'ARTIFACT_UNVERIFIED' })
  head = async () => ({ ContentLength: 42, ContentType: 'image/webp', ChecksumSHA256: 'wrong' })
  await assert.rejects(ack(), /metadata mismatch/)
  connected = false
  await assert.rejects(ack(), /account not connected/)
  assert.equal(f.writes(), 0)
  assert.equal(diskWrites, 0)
})

test('lease expiry during successful HEAD prevents publication', async () => {
  const f = fixture()
  head = async () => {
    f.job.leaseExpiresAt = new Date(0)
    return { ContentLength: 42, ContentType: 'image/webp', ETag: '"artifact"', ChecksumSHA256: checksum }
  }
  onTestFinished(() => { head = async () => { throw new Error('HEAD unavailable') } })
  await assert.rejects(publish({ worker: f.worker, id: f.job.id, lease: f.lease, action: 'ack', bytes: 42, digest }),
    { status: 409, code: 'LEASE_STALE' })
  assert.equal(f.writes(), 0)
})
