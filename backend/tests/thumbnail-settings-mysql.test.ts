import { fixtureReceipt } from './fixture-artifact.js'
import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import sharp from 'sharp'

// Only opt in with an explicitly named, disposable local database.
const database = process.env.THUMBNAIL_SETTINGS_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/thumbnail_settings_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, {
  DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/thumbnail_settings_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test.skipIf(!database)('manual frame queue publishes atomically, fences stale jobs and recovers leases in MySQL', async () => {
  const [{ prisma }, { getThumbnailSettings, putThumbnailSettings }, { sourceVersion, thumbnailVersion }, queue] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/modules/files/thumbnail-settings.js'),
    import('../src/modules/media/version.js'), import('../src/modules/renditions/manual-frame-queue.js'),
  ])
  const root = await mkdtemp(path.join(tmpdir(), 'thumbnail-settings-mysql-'))
  await mkdir(path.join(root, 'scratch'))
  const user = await prisma.user.create({ data: { name: 'Thumbnail test', email: `${randomUUID()}@test.invalid`, passwordHash: 'unused' } })
  const account = await prisma.connectedAccount.create({ data: {
    userId: user.id, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [],
  } })
  const previousLimit = process.env.MANUAL_FRAME_MAX_ATTEMPTS
  delete process.env.MANUAL_FRAME_MAX_ATTEMPTS
  onTestFinished(async () => {
    if (previousLimit === undefined) delete process.env.MANUAL_FRAME_MAX_ATTEMPTS
    else process.env.MANUAL_FRAME_MAX_ATTEMPTS = previousLimit
    await prisma.user.delete({ where: { id: user.id } })
    await prisma.$disconnect()
    await rm(root, { recursive: true, force: true })
  })
  const file = await prisma.file.create({ data: {
    userId: user.id, connectedAccountId: account.id, provider: 's3', providerFileId: randomUUID(),
    name: 'video.mp4', mimeType: 'video/mp4', sizeBytes: 8n, checksum: 'source1',
  } })
  const get = () => getThumbnailSettings(file.id, user.id)
  const put = (x: number, y: number, timestampMs?: number | null) =>
    putThumbnailSettings({ id: file.id, userId: user.id, input: { x, y, ...(timestampMs === undefined ? {} : { timestampMs }) } })
  const signal = new AbortController().signal
  const outputs = new Map<string, { thumbnail: Buffer; poster: Buffer }>()
  for (const [index, label] of ['first', 'stale', 'second', 'restored-away', 'old-source', 'new-source', 'expired', 'reclaimed'].entries()) {
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: index * 20, g: 10, b: 20 } } }).webp().toBuffer()
    outputs.set(label, { thumbnail: image, poster: image })
  }
  const output = (label: string) => outputs.get(label)!
  const deps: import('../src/modules/renditions/manual-frame-queue.js').ManualFrameDependencies = {
  }
  const claim = async () => {
    const job = await queue.claimManualFrame(prisma)
    assert.ok(job)
    return job
  }
  const processJob = (job: Awaited<ReturnType<typeof claim>>, render = async () => output('first')) =>
    queue.processManualFrame(root, { db: prisma, claim: job, deps: { ...deps, dispatch: async options => {
      const result = await render()
      await writeFile(path.join(options.outputDir, 'thumbnail.webp'), JSON.stringify(fixtureReceipt('thumbnail.webp', result.thumbnail)))
      await writeFile(path.join(options.outputDir, 'poster.webp'), JSON.stringify(fixtureReceipt('poster.webp', result.poster)))
      return { thumbnail: 'thumbnail.webp', poster: 'poster.webp' }
    } }, shutdown: signal })

  const automaticVersion = (await get()).thumbnailVersion
  assert.equal((await put(0.1, 0.9)).thumbnailVersion, automaticVersion)
  assert.equal(await prisma.thumbnailOverride.findUnique({ where: { fileId: file.id } }), null)
  const firstPending = await put(0.2, 0.3, 500)
  assert.deepEqual([firstPending.x, firstPending.y, firstPending.timestampMs, firstPending.status], [0.1, 0.9, null, 'pending'])
  assert.equal(await processJob(await claim()), true)
  let current = await get()
  assert.deepEqual([current.x, current.y, current.timestampMs, current.status], [0.2, 0.3, 500, 'ready'])
  assert.notEqual(current.thumbnailVersion, automaticVersion)
  let row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  let stored = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  assert.match(stored.thumbnailOverrideVersion!, /^[a-f0-9]{64}$/)
  assert.equal(row.version, stored.thumbnailOverrideVersion)
  assert.equal(stored.thumbnailOverrideSource, sourceVersion(stored))
  assert.deepEqual(row.thumbnailReceipt, fixtureReceipt('thumbnail.webp', output('first').thumbnail))
  assert.deepEqual(row.posterReceipt, fixtureReceipt('poster.webp', output('first').poster))
  const firstManual = current.thumbnailVersion
  assert.equal((await put(0.4, 0.5)).thumbnailVersion, firstManual)

  // Supersede an already-rendering request; its completed result must not
  // replace the old bytes or the newer pending request.
  await put(0.6, 0.7, 1000)
  const stale = await claim()
  const started = deferred(), release = deferred()
  const staleRun = processJob(stale, async () => { started.resolve(); await release.promise; return output('stale') })
  await started.promise
  current = await put(0.8, 0.9, 1500)
  assert.deepEqual([current.x, current.y, current.timestampMs, current.status], [0.4, 0.5, 500, 'pending'])
  release.resolve()
  assert.equal(await staleRun, true)
  row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.deepEqual(row.thumbnailReceipt, fixtureReceipt('thumbnail.webp', output('first').thumbnail))
  assert.equal(row.requestTimestampMs, 1500)
  assert.notEqual(row.requestId, stale.requestId)
  // A position-only change is immediate and also updates the pending crop.
  current = await put(0.33, 0.66)
  assert.deepEqual([current.x, current.y, current.timestampMs, current.status], [0.33, 0.66, 500, 'pending'])
  assert.equal(await processJob(await claim(), async () => output('second')), true)
  current = await get()
  assert.deepEqual([current.x, current.y, current.timestampMs, current.status], [0.33, 0.66, 1500, 'ready'])
  assert.notEqual(current.thumbnailVersion, firstManual)
  const secondManual = current.thumbnailVersion
  assert.equal((await put(0.33, 0.66, 500)).thumbnailVersion, firstManual)
  assert.equal((await put(0.33, 0.66, 1500)).thumbnailVersion, secondManual)
  assert.equal((await getThumbnailSettings(file.id, user.id)).status, 'ready')

  // Restore invalidates an in-flight claim and deletes the stored bytes.
  await put(0.1, 0.1, 1700)
  const toRestore = await claim()
  const startedRestore = deferred(), releaseRestore = deferred()
  const restoreRun = processJob(toRestore, async () => { startedRestore.resolve(); await releaseRestore.promise; return output('restored-away') })
  await startedRestore.promise
  current = await put(0.5, 0.5, null)
  assert.deepEqual([current.x, current.y, current.timestampMs, current.status, current.thumbnailVersion], [0.5, 0.5, null, 'ready', automaticVersion])
  releaseRestore.resolve()
  assert.equal(await restoreRun, true)
  assert.equal(await prisma.thumbnailOverride.findUnique({ where: { fileId: file.id } }), null)

  // A source replacement during extraction invalidates both the prior active
  // identity and the pending result, without relying on timestamps or names.
  await put(0.2, 0.2, 2000)
  await processJob(await claim())
  const preReplacement = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  // Even identical encoded bytes published after restore get a fresh identity.
  assert.notEqual(thumbnailVersion(preReplacement), firstManual)
  await put(0.4, 0.4, 2500)
  const oldSource = await claim()
  const startedSource = deferred(), releaseSource = deferred()
  const sourceRun = processJob(oldSource, async () => { startedSource.resolve(); await releaseSource.promise; return output('old-source') })
  await startedSource.promise
  await prisma.file.update({ where: { id: file.id }, data: { checksum: 'source2' } })
  current = await get()
  assert.equal(current.timestampMs, null)
  assert.equal(current.status, 'ready')
  assert.notEqual(current.thumbnailVersion, thumbnailVersion(preReplacement))
  releaseSource.resolve()
  assert.equal(await sourceRun, true)
  row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.equal(row.requestId, null)
  assert.deepEqual(row.thumbnailReceipt, fixtureReceipt('thumbnail.webp', output('first').thumbnail))

  // Failure leaves a prior valid manual result intact, with a visible failed
  // status. A fresh request may immediately retry with a new identity.
  await put(0.4, 0.4, 3000)
  await processJob(await claim(), async () => output('new-source'))
  const beforeFailure = await get()
  process.env.MANUAL_FRAME_MAX_ATTEMPTS = '1'
  await put(0.9, 0.9, 3500)
  await processJob(await claim(), async () => { throw new Error('test render failure') })
  current = await get()
  assert.deepEqual([current.x, current.y, current.timestampMs, current.status, current.thumbnailVersion],
    [0.4, 0.4, 3000, 'failed', beforeFailure.thumbnailVersion])
  row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.deepEqual(row.thumbnailReceipt, fixtureReceipt('thumbnail.webp', output('new-source').thumbnail))
  delete process.env.MANUAL_FRAME_MAX_ATTEMPTS

  // Multiple claimers see a single winner; an expired lease can be reclaimed
  // and the old token cannot publish after the new token takes ownership.
  await put(0.1, 0.2, 4000)
  const claims = await Promise.all(Array.from({ length: 8 }, () => queue.claimManualFrame(prisma)))
  assert.equal(claims.filter(Boolean).length, 1)
  const expired = claims.find(Boolean)!
  await prisma.thumbnailOverride.update({ where: { fileId: file.id }, data: { claimExpiresAt: new Date(0) } })
  const reclaimed = await claim()
  assert.notEqual(reclaimed.token, expired.token)
  await processJob(expired, async () => output('expired'))
  assert.equal((await get()).timestampMs, 3000)
  await processJob(reclaimed, async () => output('reclaimed'))
  assert.equal((await get()).timestampMs, 4000)
  row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.deepEqual(row.thumbnailReceipt, fixtureReceipt('thumbnail.webp', output('reclaimed').thumbnail))
  stored = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  assert.equal(stored.thumbnailOverrideSource, sourceVersion(stored))

  // A stale failure cannot mark a newer request failed or delay its retry.
  await put(0.1, 0.1, 4100)
  const failingOld = await claim()
  const startedFail = deferred(), releaseFail = deferred()
  const failRun = processJob(failingOld, async () => { startedFail.resolve(); await releaseFail.promise; throw new Error('late failure') })
  await startedFail.promise
  await put(0.7, 0.8, 4200)
  releaseFail.resolve()
  await failRun
  current = await get()
  assert.equal(current.status, 'pending')
  assert.equal(current.timestampMs, 4000)
  row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.equal(row.requestTimestampMs, 4200)
  assert.equal(row.attempts, 0)
  await processJob(await claim())
  assert.equal((await get()).timestampMs, 4200)

  // Cooperative shutdown returns the claim without consuming an attempt and
  // cleans up the scratch directory; a restarted worker can finish it.
  await put(0.2, 0.3, 4300)
  const shuttingDown = await claim()
  const shutdown = new AbortController(), staging = deferred()
  const stopped = queue.processManualFrame(root, {
    db: prisma,
    claim: shuttingDown,
    deps: { ...deps,
      dispatch: async ({ signal: abort }) => {
        staging.resolve()
        return await new Promise<never>((_resolve, reject) => {
          if (abort.aborted) reject(new Error('stopped'))
          else abort.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
        })
      },
    },
    shutdown: shutdown.signal,
  })
  await staging.promise
  shutdown.abort()
  assert.equal(await stopped, true)
  row = await prisma.thumbnailOverride.findUniqueOrThrow({ where: { fileId: file.id } })
  assert.equal(row.requestStatus, 'queued')
  assert.equal(row.attempts, 0)
  assert.equal((await get()).timestampMs, 4200)
  await processJob(await claim())
  assert.equal((await get()).timestampMs, 4300)

  const { prepareFrameTransfer } = await import('../src/modules/compression/frame-transfer.js')
  const before = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  const compressed = { ...before, providerFileId: randomUUID(), sizeBytes: 5n }
  const transfer = { fileId: file.id, userId: user.id, previous: sourceVersion(before), version: sourceVersion(compressed) }
  const replace = () => prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
    await prepareFrameTransfer(tx, transfer)
    await tx.file.update({ where: { id: file.id }, data: { providerFileId: compressed.providerFileId,
      sizeBytes: compressed.sizeBytes, thumbnailOverrideSource: transfer.version } })
  })
  await put(0.5, 0.5, 4400)
  const busy = await claim()
  await assert.rejects(replace(), { code: 'COMPRESSION_SOURCE_BUSY' })
  assert.equal(await processJob(busy), true)
  await replace()
  await put(0.5, 0.5, null)
  for (const timestampMs of [4200, 4300, 4400]) {
    const restored = await put(0.5, 0.5, timestampMs)
    assert.deepEqual([restored.status, restored.timestampMs], ['ready', timestampMs])
  }
  // The foreign key cleans up history and pending work when a file is deleted.
  await prisma.file.delete({ where: { id: file.id } })
  assert.equal(await prisma.thumbnailOverride.findUnique({ where: { fileId: file.id } }), null)
  assert.equal(await prisma.savedFrame.count({ where: { fileId: file.id } }), 0)
  assert.deepEqual(await readdir(path.join(root, 'scratch')), [])
})
