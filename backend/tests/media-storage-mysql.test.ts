import { afterEach, describe, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'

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

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function publicationFixture() {
  const [{ prisma }, { sourceVersion }, { leaseDigest }, { publish, readOutput, cleanupOutputs }] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/modules/media/version.js'),
    import('../src/modules/media/types.js'), import('../src/modules/media/storage.js'),
  ])
  const root = await fs.mkdtemp(path.join(tmpdir(), 'media-storage-mysql-'))
  const previousDir = process.env.MEDIA_OUTPUT_DIR
  process.env.MEDIA_OUTPUT_DIR = root
  const user = await prisma.user.create({ data: {
    name: 'Media test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused', role: 'admin',
  } })
  const account = await prisma.connectedAccount.create({ data: {
    userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
  } })
  onTestFinished(async () => {
    await prisma.user.delete({ where: { id: user.id } })
    await prisma.$disconnect()
    if (previousDir === undefined) delete process.env.MEDIA_OUTPUT_DIR
    else process.env.MEDIA_OUTPUT_DIR = previousDir
    await fs.rm(root, { recursive: true, force: true })
  })
  const image = await sharp({ create: { width: 64, height: 32, channels: 3, background: 'red' } }).webp().toBuffer()

  async function fixture() {
    const file = await prisma.file.create({ data: {
      userId: user.id, connectedAccountId: account.id, provider: 's3', providerFileId: randomUUID(),
      name: 'fixture.png', mimeType: 'image/png', sizeBytes: 123n,
    } })
    const row = await prisma.registeredWorker.create({ data: {
      userId: user.id, name: 'Fixture', status: 'active', grants: [{ task: 'image.thumbnail' }],
      credentialHash: leaseDigest(randomUUID()), mediaFailures: 2, mediaCooldownUntil: new Date(),
    } })
    const lease = randomUUID()
    const job = await prisma.mediaJob.create({ data: {
      fileId: file.id, userId: user.id, task: 'image.thumbnail', sourceVersion: sourceVersion(file),
      status: 'leased', workerId: row.id, leaseHash: leaseDigest(lease), leaseExpiresAt: new Date(Date.now() + 120_000),
    } })
    return { file, job, worker: { id: row.id, userId: user.id }, lease }
  }

  return {
    fixture,
    publish,
    image,
    prisma,
    readOutput,
    cleanupOutputs,
    root,
  }
}

describe.skipIf(!testDatabase)('publication and cleanup use real MySQL row locks', () => {
  test('a result pins the worker and source until its commit', async () => {
    const { fixture, publish, image, prisma, readOutput } = await publicationFixture()
    const { file, job, worker, lease } = await fixture()
    const reached = deferred()
    const release = deferred()
    const link = fs.link
    spyOn(fs, 'link').mockImplementation(async (...args: Parameters<typeof fs.link>) => {
      await link(...args)
      reached.resolve()
      await release.promise
    })
    const publication = publish({ worker, id: job.id, lease, data: image })
    await Promise.race([reached.promise, publication.then(() => { throw new Error('publisher did not reach the link gate') })])
    let sourceChanged = false
    let workerRevoked = false
    const replacement = prisma.file.update({ where: { id: file.id }, data: { providerFileId: randomUUID() } })
      .then(() => { sourceChanged = true })
    const revocation = prisma.registeredWorker.update({ where: { id: worker.id }, data: { status: 'revoked' } })
      .then(() => { workerRevoked = true })
    try {
      await delay(100)
      assert.equal(sourceChanged, false)
      assert.equal(workerRevoked, false)
    } finally { release.resolve() }
    await publication
    await Promise.all([replacement, revocation])
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(saved.status, 'completed')
    assert.ok(saved.outputKey)
    assert.deepEqual(await readOutput(saved.outputKey), image)
    const savedWorker = await prisma.registeredWorker.findUniqueOrThrow({ where: { id: worker.id } })
    assert.equal(savedWorker.mediaFailures, 0)
    assert.equal(savedWorker.mediaCooldownUntil, null)
  }, 30_000)

  test('orphan cleanup waits for the transaction that is publishing', async () => {
    const { fixture, publish, image, cleanupOutputs, prisma, readOutput } = await publicationFixture()
    const { job, worker, lease } = await fixture()
    const reached = deferred()
    const release = deferred()
    const link = fs.link
    spyOn(fs, 'link').mockImplementation(async (...args: Parameters<typeof fs.link>) => {
      await link(...args)
      const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
      await fs.utimes(args[1], old, old)
      reached.resolve()
      await release.promise
    })
    const publication = publish({ worker, id: job.id, lease, data: image })
    await Promise.race([reached.promise, publication.then(() => { throw new Error('publisher did not reach the link gate') })])
    let done = false
    const cleaning = cleanupOutputs().then(() => { done = true })
    try {
      await delay(100)
      assert.equal(done, false)
    } finally { release.resolve() }
    await publication
    await cleaning
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.ok(saved.outputKey)
    assert.deepEqual(await readOutput(saved.outputKey), image)
  }, 30_000)

  test('successful built-in publication resets its durable cooldown', async () => {
    const publication = await publicationFixture()
    const { fixture, prisma, publish, image } = publication
    const { job, lease } = await fixture()
    await prisma.mediaJob.update({ where: { id: job.id }, data: { workerId: 'builtin' } })
    await prisma.mediaRuntime.upsert({ where: { id: 'builtin' },
      create: { id: 'builtin', failures: 3, cooldownUntil: new Date() },
      update: { failures: 3, cooldownUntil: new Date() } })
    await publish({ worker: { id: 'builtin', userId: null }, id: job.id, lease, data: image })
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    const runtime = await prisma.mediaRuntime.findUniqueOrThrow({ where: { id: 'builtin' } })
    assert.equal(saved.status, 'completed')
    assert.equal(runtime.failures, 0)
    assert.equal(runtime.cooldownUntil, null)
  }, 30_000)

  test('old content references are cleared before their bytes are reclaimed', async () => {
    const publication = await publicationFixture()
    const { fixture, publish, image, prisma, root, cleanupOutputs, readOutput } = publication
    const { file, job, worker, lease } = await fixture()
    await publish({ worker, id: job.id, lease, data: image })
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.ok(saved.outputKey)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await fs.utimes(path.join(root, saved.outputKey), old, old)
    await prisma.file.update({ where: { id: file.id }, data: { providerFileId: randomUUID() } })
    await cleanupOutputs()
    assert.equal((await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).outputKey, null)
    assert.equal(await readOutput(saved.outputKey), null)
  }, 30_000)

  test('a hard-deleted file leaves an orphan which is safely reclaimed', async () => {
    const publication = await publicationFixture()
    const { fixture, publish, image, prisma, root, cleanupOutputs, readOutput } = publication
    const { file, job, worker, lease } = await fixture()
    await publish({ worker, id: job.id, lease, data: image })
    const saved = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.ok(saved.outputKey)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    await fs.utimes(path.join(root, saved.outputKey), old, old)
    await prisma.file.delete({ where: { id: file.id } })
    assert.equal(await prisma.mediaJob.findUnique({ where: { id: job.id } }), null)
    await cleanupOutputs()
    assert.equal(await readOutput(saved.outputKey), null)
  }, 30_000)
})

afterEach(() => { mock.restore() })
