import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')
const { leaseDigest } = require('../src/modules/media/types.js') as typeof import('../src/modules/media/types.js')
const { readOutput, publish, cleanupOutputs } = require('../src/modules/media/storage.js') as typeof import('../src/modules/media/storage.js')
const { getThumbnail } = require('../src/modules/media/delivery.js') as typeof import('../src/modules/media/delivery.js')

async function rootDirectory() {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'media-recovery-'))
  const saved = process.env.MEDIA_OUTPUT_DIR
  process.env.MEDIA_OUTPUT_DIR = dir
  onTestFinished(async () => {
    if (saved === undefined) delete process.env.MEDIA_OUTPUT_DIR
    else process.env.MEDIA_OUTPUT_DIR = saved
    await fs.rm(dir, { recursive: true, force: true })
  })
  return dir
}

function name(id: string, data: Buffer) {
  return `v1-${id}-0123456789abcdef-${createHash('sha256').update(data).digest('hex')}.webp`
}

test('warm reads bypass disk-space checks; misses fail closed during a volume or space outage', async () => {
  const dir = await rootDirectory()
  const data = Buffer.from('synthetic derivative data at least twenty bytes long')
  const key = name(randomUUID(), data)
  await fs.writeFile(path.join(dir, key), data)
  let statfsCalls = 0
  let low = true
  const original = fs.statfs.bind(fs)
  spyOn(fs, 'statfs').mockImplementation((async (...args: any[]) => {
    statfsCalls++
    if (low) return { bsize: 4096n, bavail: 0n, files: 100n, ffree: 100n }
    return (original as any)(...args)
  }) as any)

  assert.deepEqual(await readOutput(key), data)
  assert.equal(statfsCalls, 0, 'a durable hit does not run disk quota or maintenance work')
  await fs.writeFile(path.join(dir, key), Buffer.from('corrupt derivative with enough bytes'))
  await assert.rejects(readOutput(key), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  await fs.unlink(path.join(dir, key))
  await assert.rejects(readOutput(key), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  low = false
  assert.equal(await readOutput(key), null, 'a genuinely missing output can be repaired when storage is healthy')
  process.env.MEDIA_OUTPUT_DIR = path.join(dir, 'missing-volume')
  await assert.rejects(readOutput(key), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  delete process.env.MEDIA_OUTPUT_DIR
  await assert.rejects(readOutput(key), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
})

test('delivery preserves a completed pointer during a volume outage and serves healthy hits without queue work', async () => {
  const dir = await rootDirectory()
  const file = { id: randomUUID(), userId: randomUUID(), connectedAccountId: randomUUID(), provider: 's3',
    providerFileId: 'fixture', checksum: null, sizeBytes: 123n, mimeType: 'image/png', status: 'active', deletedAt: null }
  const data = Buffer.from('synthetic derivative data at least twenty bytes long')
  const key = name(randomUUID(), data)
  await fs.writeFile(path.join(dir, key), data)
  const savedJob = Reflect.get(prisma.mediaJob, 'findUnique')
  const savedFile = Reflect.get(prisma.file, 'findUnique')
  const savedTransaction = Reflect.get(prisma, '$transaction')
  let transactions = 0
  Reflect.set(prisma.mediaJob, 'findUnique', async () => ({ status: 'completed', outputKey: key, priority: 100, updatedAt: new Date() }))
  Reflect.set(prisma.file, 'findUnique', async () => file)
  Reflect.set(prisma, '$transaction', async () => { transactions++; throw new Error('unexpected queue work') })
  onTestFinished(() => {
    Reflect.set(prisma.mediaJob, 'findUnique', savedJob)
    Reflect.set(prisma.file, 'findUnique', savedFile)
    Reflect.set(prisma, '$transaction', savedTransaction)
  })
  assert.deepEqual(await getThumbnail(file as any), data)
  assert.equal(transactions, 0)
  process.env.MEDIA_OUTPUT_DIR = path.join(dir, 'missing-volume')
  await assert.rejects(getThumbnail(file as any), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  assert.equal(transactions, 0, 'do not discard the saved pointer or enqueue on missing storage')
})

test('low space, exhausted inodes and an ENOSPC race never commit an output pointer', async () => {
  const dir = await rootDirectory()
  const userId = randomUUID()
  const file = { id: randomUUID(), userId, connectedAccountId: randomUUID(), provider: 's3',
    providerFileId: 'fixture', checksum: null, sizeBytes: 123n, mimeType: 'image/png', status: 'active', deletedAt: null }
  const worker = { id: randomUUID(), userId }
  const lease = 'test-only-lease'
  const clock = new Date()
  const job: any = { id: randomUUID(), fileId: file.id, userId, task: 'image.thumbnail',
    sourceVersion: sourceVersion(file as any), profileVersion: 1, status: 'leased', attempt: 1, workerId: worker.id,
    leaseHash: leaseDigest(lease), leaseExpiresAt: new Date(clock.getTime() + 60_000), outputKey: null }
  let commits = 0
  let expireBeforePostpone = false
  const tx: any = {
    $queryRaw: async (sql: TemplateStringsArray) => sql.join('?').includes('UTC_TIMESTAMP') ? [{ ts: clock }] : [{ id: 'locked' }],
    $executeRaw: async (sql: TemplateStringsArray, ...params: any[]) => {
      if (!sql.join('?').includes("SET status = 'queued'")) { commits++; return 1 }
      assert.match(sql.join('?'), /leaseExpiresAt > UTC_TIMESTAMP\(3\)/)
      const [seconds, id, workerId, hash] = params
      assert.equal(id, job.id)
      if (expireBeforePostpone) job.leaseExpiresAt = clock
      if (job.status !== 'leased' || job.workerId !== workerId || job.leaseHash !== hash || job.leaseExpiresAt <= clock) return 0
      Object.assign(job, { status: 'queued', attempt: Math.max(0, job.attempt - 1),
        availableAt: new Date(clock.getTime() + seconds * 1000), workerId: null,
        leaseHash: null, leaseExpiresAt: null, errorCode: 'STORAGE_UNAVAILABLE' })
      return 1
    },
    mediaJob: { findUnique: async () => ({ ...job, file }) },
    registeredWorker: {
      findFirst: async () => ({ grants: [{ task: 'image.thumbnail' }], credentialHash: 'fixture' }),
      update: async () => ({}),
    },
  }
  const savedTransaction = Reflect.get(prisma, '$transaction')
  Reflect.set(prisma, '$transaction', async (run: Function) => run(tx))
  onTestFinished(() => Reflect.set(prisma, '$transaction', savedTransaction))
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).webp().toBuffer()
  const original = fs.statfs.bind(fs)
  let mode: 'bytes' | 'inodes' | 'normal' = 'bytes'
  spyOn(fs, 'statfs').mockImplementation((async (...args: any[]) => {
    if (mode === 'bytes') return { bsize: 4096n, bavail: 0n, files: 100n, ffree: 100n }
    if (mode === 'inodes') return { bsize: 4096n, bavail: 1_000_000n, files: 100n, ffree: 0n }
    return (original as any)(...args)
  }) as any)
  for (mode of ['bytes', 'inodes'] as const) {
    await assert.rejects(publish({ worker, id: job.id, lease, data: image }), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
    assert.deepEqual(await fs.readdir(dir), [])
    assert.equal(commits, 0)
    assert.equal(job.status, 'queued')
    assert.equal(job.attempt, 0, 'a storage outage does not exhaust rendering attempts')
    assert.equal(job.availableAt.getTime(), clock.getTime() + 60_000)
    assert.equal(job.errorCode, 'STORAGE_UNAVAILABLE')
    Object.assign(job, { status: 'leased', attempt: 1, workerId: worker.id,
      leaseHash: leaseDigest(lease), leaseExpiresAt: new Date(clock.getTime() + 60_000) })
  }
  mode = 'normal'
  spyOn(fs, 'link').mockImplementation((async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }) as any)
  await assert.rejects(publish({ worker, id: job.id, lease, data: image }), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  assert.equal(commits, 0)
  assert.equal(job.outputKey, null)
  assert.equal(job.status, 'queued')
  assert.equal(job.attempt, 0)
  assert.deepEqual(await fs.readdir(dir), [], 'failed writes leave no temporary file')

  // A lease that expires after the locked check is not resurrected by the
  // storage backoff; the regular lease recovery path remains responsible.
  mode = 'bytes'
  expireBeforePostpone = true
  Object.assign(job, { status: 'leased', attempt: 1, workerId: worker.id,
    leaseHash: leaseDigest(lease), leaseExpiresAt: new Date(clock.getTime() + 60_000) })
  await assert.rejects(publish({ worker, id: job.id, lease, data: image }), { status: 503, code: 'MEDIA_STORAGE_UNAVAILABLE' })
  assert.equal(job.status, 'leased')
  assert.equal(job.attempt, 1)
})

test('cleanup preserves the current profile in trash and reclaims obsolete profile outputs', async () => {
  const dir = await rootDirectory()
  const userId = randomUUID()
  const file = { id: randomUUID(), userId, connectedAccountId: randomUUID(), provider: 's3', providerFileId: 'fixture',
    checksum: null, sizeBytes: 123n, mimeType: 'image/png', status: 'deleted', deletedAt: new Date() }
  const data = Buffer.from('synthetic derivative data at least twenty bytes long')
  const job: any = { id: randomUUID(), fileId: file.id, userId, task: 'image.thumbnail',
    sourceVersion: sourceVersion(file as any), profileVersion: 1, outputKey: null, outputBytes: data.length }
  const key = job.outputKey = name(job.id, data)
  await fs.writeFile(path.join(dir, key), data)
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await fs.utimes(path.join(dir, key), old, old)
  const tx: any = {
    $queryRaw: async () => [],
    mediaJob: {
      findUnique: async () => ({ ...job, file }),
      findFirst: async ({ where }: any) => job.outputKey === where.outputKey ? { id: job.id } : null,
      updateMany: async ({ where, data }: any) => {
        if (job.outputKey !== where.outputKey) return { count: 0 }
        Object.assign(job, data)
        return { count: 1 }
      },
    },
  }
  const savedTransaction = Reflect.get(prisma, '$transaction')
  const savedFind = Reflect.get(prisma.mediaJob, 'findUnique')
  Reflect.set(prisma, '$transaction', async (run: Function) => run(tx))
  Reflect.set(prisma.mediaJob, 'findUnique', async () => ({ fileId: file.id }))
  onTestFinished(() => {
    Reflect.set(prisma, '$transaction', savedTransaction)
    Reflect.set(prisma.mediaJob, 'findUnique', savedFind)
  })
  await cleanupOutputs()
  assert.deepEqual(await readOutput(key), data)
  assert.equal(job.outputKey, key)
  job.profileVersion = 0
  await cleanupOutputs()
  assert.equal(job.outputKey, null)
  assert.equal(job.outputBytes, null)
  assert.equal(await readOutput(key), null)
})

afterEach(() => { mock.restore() })
