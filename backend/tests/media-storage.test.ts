import { afterEach, describe, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'
import type { Prisma } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { leaseDigest } = require('../src/modules/media/types.js')
const { sourceVersion } = require('../src/modules/media/version.js')
const { publish, readOutput, cleanupOutputs } = require('../src/modules/media/storage.js')

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

// Serialize transactions like the worker/file/job row locks. The mock also
// implements scheduler.checkLease, rather than replacing the authorization
// function, so tests exercise its real source, worker and lease checks.
async function setup() {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'media-storage-'))
  const dir = path.join(root, 'nested', 'outputs')
  const savedEnv = process.env.MEDIA_OUTPUT_DIR
  process.env.MEDIA_OUTPUT_DIR = dir
  const userId = randomUUID()
  const file = {
    id: randomUUID(), userId, connectedAccountId: randomUUID(), provider: 's3', providerFileId: 'fixture',
    checksum: null, sizeBytes: 123n, mimeType: 'image/png', status: 'active', deletedAt: null,
    mediaWidth: null, mediaHeight: null, updatedAt: new Date(),
  }
  const worker = { id: randomUUID(), userId }
  const lease = 'a-test-only-lease'
  const now = Date.now()
  const job: any = {
    id: randomUUID(), fileId: file.id, userId, task: 'image.thumbnail', sourceVersion: sourceVersion(file),
    profileVersion: 1, status: 'leased', workerId: worker.id, leaseHash: leaseDigest(lease),
    leaseExpiresAt: new Date(now + 60_000), outputKey: null, outputBytes: null, errorCode: null,
  }
  const db: any = {
    file, job, worker, workerStatus: 'active', workerGrants: [{ task: 'image.thumbnail' }],
    ownerActive: true, now, transactionCount: 0, beforeTransaction: undefined, loseAcknowledgement: 0,
  }
  const savedTransaction = Reflect.get(prisma, '$transaction')
  const savedFind = Reflect.get(prisma.mediaJob, 'findUnique')
  let tail = Promise.resolve()

  function findUnique(args: any) {
    if (!db.job || args.where.id !== db.job.id) return null
    if (args.include?.file) return { ...db.job, file: { ...db.file } }
    return { ...db.job }
  }
  const tx: any = {
    $queryRaw: async (parts: TemplateStringsArray, ...params: any[]) => {
      const sql = parts.join('?')
      if (sql.includes('UTC_TIMESTAMP')) return [{ ts: new Date(db.now) }]
      if (sql.includes('FROM workers')) return params[0] === worker.id ? [{ id: worker.id }] : []
      if (sql.includes('FROM users')) return db.ownerActive ? [{ id: userId }] : []
      if (sql.includes('FROM files')) return params[0] === db.file.id && (!params[1] || params[1] === db.file.userId) ? [{ id: db.file.id }] : []
      if (sql.includes('FROM media_jobs')) return db.job && params[0] === db.job.id ? [{ id: db.job.id }] : []
      throw new Error(`Unexpected query: ${sql}`)
    },
    $executeRaw: async (parts: TemplateStringsArray, ...params: any[]) => {
      const sql = parts.join('?')
      assert.match(sql, /UPDATE media_jobs/)
      assert.match(sql, /leaseExpiresAt > UTC_TIMESTAMP\(3\)/)
      const [key, bytes, id, fileId, owner, version, profile, workerId, hash] = params
      const j = db.job
      if (!j || j.id !== id || j.fileId !== fileId || j.userId !== owner || j.sourceVersion !== version || j.profileVersion !== profile ||
          j.status !== 'leased' || j.workerId !== workerId || j.leaseHash !== hash || j.leaseExpiresAt <= new Date(db.now)) return 0
      Object.assign(j, { status: 'completed', outputKey: key, outputBytes: bytes, leaseHash: null, leaseExpiresAt: null, errorCode: null })
      return 1
    },
    mediaJob: {
      findUnique: async (args: any) => findUnique(args),
      findFirst: async ({ where }: any) => db.job?.outputKey === where.outputKey ? { id: db.job.id } : null,
      updateMany: async ({ where, data }: any) => {
        if (!db.job || db.job.id !== where.id || db.job.outputKey !== where.outputKey) return { count: 0 }
        Object.assign(db.job, data)
        return { count: 1 }
      },
    },
    registeredWorker: {
      findFirst: async () => db.workerStatus === 'active' && db.ownerActive
        ? { grants: db.workerGrants, credentialHash: 'fixture' } : null,
      update: async () => ({}),
    },
  }
  Reflect.set(prisma.mediaJob, 'findUnique', async (args: any) => findUnique(args))
  Reflect.set(prisma, '$transaction', async (fn: any) => {
    const before = tail
    const done = deferred()
    tail = done.promise
    await before
    const number = ++db.transactionCount
    try {
      await db.beforeTransaction?.(number)
      const result = await fn(tx)
      if (db.loseAcknowledgement === number) throw new Error('connection lost after commit')
      return result
    } finally { done.resolve() }
  })
  onTestFinished(async () => {
    Reflect.set(prisma, '$transaction', savedTransaction)
    Reflect.set(prisma.mediaJob, 'findUnique', savedFind)
    if (savedEnv === undefined) delete process.env.MEDIA_OUTPUT_DIR
    else process.env.MEDIA_OUTPUT_DIR = savedEnv
    await fs.rm(root, { recursive: true, force: true })
  })
  const image = await sharp({ create: { width: 64, height: 32, channels: 3, background: 'red' } }).webp().toBuffer()
  return { root, dir, db, job, file, worker, lease, image }
}

async function age(filePath: string) {
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await fs.utimes(filePath, old, old)
}

test('thumbnail publication saves original dimensions without advancing file revision', async () => {
  const { file, job, worker, lease, image } = await setup()
  const before = sourceVersion(file)
  const writes = spyOn(prisma.file, 'updateMany').mockImplementation(async ({ data }: Prisma.FileUpdateManyArgs) => {
    Object.assign(file, data)
    return { count: 1 }
  })
  onTestFinished(() => { writes.mockRestore() })
  await publish({ worker, id: job.id, lease, data: image, dimensions: { width: 1920, height: 1080 } })
  assert.deepEqual(writes.mock.calls[0][0], {
    where: {
      id: file.id, userId: file.userId, status: 'active', updatedAt: file.updatedAt,
      OR: [{ mediaWidth: null }, { mediaHeight: null }],
    },
    data: { mediaWidth: 1920, mediaHeight: 1080, updatedAt: file.updatedAt },
  })
  assert.equal(sourceVersion(file), before)
  assert.equal(file.checksum, null)
})

test('publishes privately and atomically, with bounded integrity-checked reads', async () => {
  const { root, dir, job, worker, lease, image } = await setup()
  await publish({ worker, id: job.id, lease, data: image })
  assert.equal(job.status, 'completed')
  assert.equal(job.outputBytes, image.length)
  assert.equal(job.leaseHash, null)
  assert.match(job.outputKey, /^v1-[A-Za-z0-9_-]{1,36}-[0-9a-f]{16}-[0-9a-f]{64}\.webp$/)
  assert.ok(job.outputKey.length <= 128)
  assert.deepEqual(await fs.readdir(dir), [job.outputKey])
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700)
  assert.equal((await fs.stat(path.join(dir, job.outputKey))).mode & 0o777, 0o600)
  assert.deepEqual(await readOutput(job.outputKey), image)
  assert.equal(await readOutput('../outside.webp'), null)

  const output = path.join(dir, job.outputKey)
  const corrupted = Buffer.from(image)
  corrupted[corrupted.length - 1] ^= 1
  await fs.writeFile(output, corrupted)
  assert.equal(await readOutput(job.outputKey), null, 'same-length corruption must be detected')
  await fs.unlink(output)
  const target = path.join(root, 'target.webp')
  await fs.writeFile(target, image)
  await fs.symlink(target, output)
  assert.equal(await readOutput(job.outputKey), null, 'must not follow symlinks')
  await fs.unlink(output)
  await fs.writeFile(output, Buffer.alloc(2 * 1024 * 1024 + 1))
  assert.equal(await readOutput(job.outputKey), null, 'must not load oversized files')
})

test('a configured directory under a symlink is synchronized and remains readable', async () => {
  const { root, job, worker, lease, image } = await setup()
  const physical = path.join(root, 'physical')
  const link = path.join(root, 'link')
  await fs.mkdir(physical)
  await fs.symlink(physical, link)
  process.env.MEDIA_OUTPUT_DIR = path.join(link, 'outputs')
  await publish({ worker, id: job.id, lease, data: image })
  assert.deepEqual(await fs.readFile(path.join(physical, 'outputs', job.outputKey)), image)
  assert.deepEqual(await readOutput(job.outputKey), image)
})

test('rejects forged, truncated, animated, oversized and oversized-dimension WebP data', async () => {
  const { dir, job, worker, lease, image } = await setup()
  const tooWide = await sharp({ create: { width: 385, height: 1, channels: 3, background: 'red' } }).webp().toBuffer()
  const trailing = Buffer.concat([image, Buffer.from('junk')])
  const short = Buffer.from(image.subarray(0, image.length - 8))
  short.writeUInt32LE(short.length - 8, 4)
  // This one has internally consistent RIFF and chunk lengths, and its
  // dimensions parse successfully, but decoding the incomplete VP8 fails.
  const brokenPixels = Buffer.from(image.subarray(0, 50))
  brokenPixels.writeUInt32LE(brokenPixels.length - 8, 4)
  brokenPixels.writeUInt32LE(brokenPixels.length - 20, 16)
  assert.equal((await sharp(brokenPixels).metadata()).width, 64)
  const animated = Buffer.concat([image, Buffer.from('ANIM\x06\x00\x00\x00\x00\x00\x00\x00\x00\x00', 'binary')])
  animated.writeUInt32LE(animated.length - 8, 4)
  for (const payload of [Buffer.from('RIFFxxxxWEBPnot-an-image'), trailing, short, brokenPixels, animated, tooWide]) {
    await assert.rejects(publish({ worker, id: job.id, lease, data: payload }), { status: 400, code: 'MEDIA_INVALID_RESULT' })
  }
  await assert.rejects(publish({ worker, id: job.id, lease, data: Buffer.alloc(2 * 1024 * 1024 + 1) }), { status: 413 })
  assert.equal(job.status, 'leased')
  assert.deepEqual(await fs.readdir(dir).catch(() => []), [])
})

describe('source, lease and worker authorization are checked again after decoding', () => {
  for (const change of ['source', 'trash', 'expiry', 'reassignment', 'revocation', 'grant'] as const) {
    test(change, async () => {
      const { dir, db, job, file, worker, lease, image } = await setup()
      db.beforeTransaction = (number: number) => {
        if (number !== 2) return
        if (change === 'source') file.providerFileId = 'replaced'
        if (change === 'trash') file.status = 'deleted'
        if (change === 'expiry') db.now += 60_001
        if (change === 'reassignment') job.workerId = randomUUID()
        if (change === 'revocation') db.workerStatus = 'revoked'
        if (change === 'grant') db.workerGrants = []
      }
      await assert.rejects(publish({ worker, id: job.id, lease, data: image }))
      assert.notEqual(job.status, 'completed')
      assert.deepEqual(await fs.readdir(dir).catch(() => []), [])
    })
  }
})

test('expiry during the disk flush cannot complete; its orphan is reconciled', async () => {
  const { dir, db, job, worker, lease, image } = await setup()
  const link = fs.link
  spyOn(fs, 'link').mockImplementation(async (...args: Parameters<typeof fs.link>) => {
    await link(...args)
    db.now += 60_001
  })
  await assert.rejects(publish({ worker, id: job.id, lease, data: image }), { status: 409 })
  assert.equal(job.status, 'leased')
  const files = await fs.readdir(dir)
  assert.equal(files.length, 1)
  await age(path.join(dir, files[0]))
  await cleanupOutputs()
  assert.deepEqual(await fs.readdir(dir), [])
})

test('a directory fsync failure never commits a non-durable reference', async () => {
  const { dir, job, worker, lease, image } = await setup()
  const open: any = fs.open
  spyOn(fs, 'open').mockImplementation(async (file: any, ...args: any[]) => {
    const handle = await open(file, ...args)
    if (String(file) === dir) handle.sync = async () => { throw new Error('fixture fsync failure') }
    return handle
  })
  await assert.rejects(publish({ worker, id: job.id, lease, data: image }), /fixture fsync failure/)
  assert.equal(job.status, 'leased')
  assert.equal(job.outputKey, null)
  const files = await fs.readdir(dir)
  assert.equal(files.length, 1)
  await age(path.join(dir, files[0]))
  await cleanupOutputs()
  assert.deepEqual(await fs.readdir(dir), [])
})

test('concurrent completions settle once; an old result cannot overwrite the winner', async () => {
  const { dir, job, worker, lease, image } = await setup()
  const other = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).webp().toBuffer()
  const results = await Promise.allSettled([
    publish({ worker, id: job.id, lease, data: image }), publish({ worker, id: job.id, lease, data: other }),
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  assert.equal(results.filter(result => result.status === 'rejected').length, 1)
  const firstKey = job.outputKey
  const firstData = await readOutput(firstKey)
  await assert.rejects(publish({ worker, id: job.id, lease, data: other }), { status: 409 })
  assert.equal(job.outputKey, firstKey)
  assert.deepEqual(await readOutput(firstKey), firstData)
  assert.deepEqual(await fs.readdir(dir), [firstKey])
})

test('lost commit acknowledgement never deletes a referenced durable output', async () => {
  const { dir, db, job, worker, lease, image } = await setup()
  db.loseAcknowledgement = 2
  await assert.rejects(publish({ worker, id: job.id, lease, data: image }), /connection lost after commit/)
  assert.equal(job.status, 'completed')
  await age(path.join(dir, job.outputKey))
  await cleanupOutputs()
  assert.deepEqual(await readOutput(job.outputKey), image)
})

test('cleanup waits for an in-flight publisher, even when its file looks stale', async () => {
  const { dir, job, worker, lease, image } = await setup()
  const reached = deferred()
  const release = deferred()
  const link = fs.link
  spyOn(fs, 'link').mockImplementation(async (...args: Parameters<typeof fs.link>) => {
    await link(...args)
    await age(String(args[1]))
    reached.resolve()
    await release.promise
  })
  const publishing = publish({ worker, id: job.id, lease, data: image })
  await Promise.race([reached.promise, publishing.then(() => { throw new Error('publisher did not reach the link gate') })])
  const cleaning = cleanupOutputs()
  await new Promise(resolve => setImmediate(resolve))
  release.resolve()
  await publishing
  await cleaning
  assert.deepEqual(await readOutput(job.outputKey), image)
  assert.deepEqual(await fs.readdir(dir), [job.outputKey])
})

test('cleanup retains a completed thumbnail from an older execution profile', async () => {
  const { dir, job, worker, lease, image } = await setup()
  await publish({ worker, id: job.id, lease, data: image })
  const key = job.outputKey
  await age(path.join(dir, key))
  job.profileVersion += 1
  await cleanupOutputs()
  assert.equal(job.outputKey, key)
  assert.deepEqual(await readOutput(key), image)
})

test('cleanup retains current trash for restore, but clears old source versions and deleted-job orphans', async () => {
  const { dir, db, job, file, worker, lease, image } = await setup()
  await publish({ worker, id: job.id, lease, data: image })
  const key = job.outputKey
  await age(path.join(dir, key))
  file.status = 'deleted'
  await cleanupOutputs()
  assert.deepEqual(await readOutput(key), image)
  assert.equal(job.outputKey, key)
  file.status = 'active'
  file.providerFileId = 'new-source'
  await cleanupOutputs()
  assert.equal(job.outputKey, null)
  assert.equal(job.outputBytes, null)
  assert.equal(await readOutput(key), null)

  // A hard deletion cascades the DB job; its older derivative is an orphan.
  await fs.writeFile(path.join(dir, key), image)
  await age(path.join(dir, key))
  db.job = null
  await cleanupOutputs()
  assert.deepEqual(await fs.readdir(dir), [])
})

test('cleanup streams bounded batches and continues its directory scan on the next turn', async () => {
  const { dir } = await setup()
  await fs.mkdir(dir, { recursive: true })
  const names = Array.from({ length: 205 }, (_, index) =>
    `${index === 0 ? '.tmp-' : ''}v1-${randomUUID()}-${index.toString(16).padStart(16, '0')}-${'a'.repeat(64)}.webp`)
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
  await Promise.all(names.map(async name => {
    const target = path.join(dir, name)
    await fs.writeFile(target, 'orphan')
    await fs.utimes(target, old, old)
  }))
  await cleanupOutputs()
  assert.equal((await fs.readdir(dir)).length, 5)
  await cleanupOutputs()
  assert.deepEqual(await fs.readdir(dir), [])
})

afterEach(() => { mock.restore() })
