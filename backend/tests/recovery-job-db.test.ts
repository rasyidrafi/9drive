import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createHash, randomUUID } from 'node:crypto'

const testDatabase = process.env.RECOVERY_TEST_DATABASE_URL
if (testDatabase) {
  const url = new URL(testDatabase)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/recovery_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, {
  DATABASE_URL: testDatabase ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), MEDIA_RECOVERY_ENABLED: 'true',
})
const { prisma } = await import('../src/config/prisma.js')
const { enqueueRecoveryInTransaction, claimRecoveryJob, heartbeatRecoveryJob, finishRecoveryJob } = await import('../src/modules/recovery/job.js')
afterAll(async () => { await prisma.$disconnect() })

test.skipIf(!testDatabase)('recovery publication is visible to a fenced legacy writer in an existing transaction', async () => {
  const { requiresRecoveryPresentation } = await import('../src/modules/recovery/restrictions.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'x', mimeType: 'image/gif', sizeBytes: 10n, contentSha256: 'a'.repeat(64) } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    const claim = await claimRecoveryJob(15_000)
    assert.ok(claim)
    await prisma.$transaction(async tx => {
      assert.equal(await requiresRecoveryPresentation(file, tx), false)
      assert.equal(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'REPAIRED', artifactKey: 'b'.repeat(64),
        outputDigest: 'c'.repeat(64), outputMime: 'image/png', outputBytes: 10n }), true)
      await tx.$queryRaw`SELECT id FROM files WHERE id = ${file.id} FOR UPDATE`
      assert.equal(await requiresRecoveryPresentation(file, tx), true)
    }, { isolationLevel: 'ReadCommitted' })
  } finally {
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
    await prisma.user.deleteMany({ where: { id: owner.id } })
  }
})

test.skipIf(!testDatabase)('migration enforces owner identity and claims enforce source, account, owner and lease fences', async () => {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  const other = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'a'.repeat(64) } })
    await assert.rejects(prisma.mediaRecoveryJob.create({ data: { userId: other.id, fileId: file.id,
      sourceVersion: 'a'.repeat(64), sourceBytes: 10n, policyVersion: 1 } }))
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    assert.equal(await prisma.mediaRecoveryJob.count(), 1)
    const otherAccount = await prisma.connectedAccount.create({ data: { userId: other.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'other@example.test', scopes: [] } })
    const otherFile = await prisma.file.create({ data: { userId: other.id, connectedAccountId: otherAccount.id, provider: 's3',
      providerFileId: randomUUID(), name: 'other', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'b'.repeat(64) } })
    await prisma.mediaRecoveryJob.updateMany({ where: { fileId: file.id }, data: { priority: 100 } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file: otherFile, enabled: true }))
    const staleFile = await prisma.file.create({ data: { userId: other.id, connectedAccountId: otherAccount.id, provider: 's3',
      providerFileId: randomUUID(), name: 'stale', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'c'.repeat(64) } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file: staleFile, enabled: true, priority: 200 }))
    await prisma.file.update({ where: { id: staleFile.id }, data: { checksum: 'new-source' } })
    await prisma.connectedAccount.update({ where: { id: account.id }, data: { status: 'disconnected' } })
    const otherClaim = await claimRecoveryJob(5000)
    assert.equal(otherClaim?.job.fileId, otherFile.id)
    assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: staleFile.id } })).status, 'SUPERSEDED')
    assert.ok(otherClaim)
    assert.equal(await finishRecoveryJob(otherClaim, { kind: 'terminal', outcome: 'NOT_MEDIA' }), true)
    await prisma.connectedAccount.update({ where: { id: account.id }, data: { status: 'connected' } })
    await prisma.user.update({ where: { id: owner.id }, data: { status: 'inactive' } })
    assert.equal(await claimRecoveryJob(5000), null)
    await prisma.user.update({ where: { id: owner.id }, data: { status: 'active' } })
    const claim = await claimRecoveryJob(5000)
    assert.ok(claim)
    assert.equal(await heartbeatRecoveryJob(claim, { leaseMs: 5000 }), true)
    assert.equal(await heartbeatRecoveryJob({ ...claim, token: 'wrong' }, { leaseMs: 5000 }), false)
    await prisma.file.update({ where: { id: file.id }, data: { checksum: 'changed' } })
    assert.equal(await heartbeatRecoveryJob(claim, { leaseMs: 5000 }), false)
    assert.equal(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'NOT_MEDIA' }), false)
    await prisma.file.update({ where: { id: file.id }, data: { checksum: null } })
    await prisma.mediaRecoveryJob.update({ where: { id: claim.job.id }, data: { leaseExpiresAt: new Date(0) } })
    assert.equal(await heartbeatRecoveryJob(claim, { leaseMs: 5000 }), false)
    const next = await claimRecoveryJob(5000)
    assert.ok(next)
    assert.notEqual(next.token, claim.token)
    assert.equal(await finishRecoveryJob(claim, { kind: 'terminal', outcome: 'NOT_MEDIA' }), false)
    assert.equal(await finishRecoveryJob(next, { kind: 'terminal', outcome: 'NOT_MEDIA' }), true)
  } finally {
    await prisma.user.deleteMany({ where: { id: { in: [owner.id, other.id] } } })
  }
})


test.skipIf(!testDatabase)('approved source stages, repairs, publishes privately and remains unchanged', async () => {
  const { executeRecoveryJob } = await import('../src/modules/recovery/execute.js')
  const { renderPresentation } = await import('../src/modules/recovery/presentation.js')
  const root = await mkdtemp(join(tmpdir(), 'recovery-publish-'))
  const png = await (await import('sharp')).default({ create: { width: 2, height: 2, channels: 4, background: '#ace0' } }).png().toBuffer()
  const gif = png.subarray(0, -12)
  const sha = createHash('sha256').update(gif).digest('hex')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'fixture', mimeType: 'application/octet-stream', sizeBytes: BigInt(gif.length), contentSha256: sha } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    const claim = await claimRecoveryJob(15_000)
    assert.ok(claim)
    let rechecks = 0
    await executeRecoveryJob({ root, claim, signal: AbortSignal.timeout(10_000), render: renderPresentation,
      openGeneration: async () => ({ conditional: false, asset: {
        mimeType: file.mimeType, size: file.sizeBytes,
        open: async (start, end) => Readable.from([gif.subarray(Number(start), Number(end + 1n))]),
      }, recheck: async () => { rechecks += 1 } }) })
    assert.equal(rechecks, 1)
    const publication = await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: claim.job.id } })
    assert.equal(publication.status, 'READY')
    assert.equal(publication.outcome, 'REPAIRED')
    assert.equal(publication.outputMime, 'image/png')
    assert.ok(publication.artifactKey)
    const expected = png
    assert.deepEqual(await readFile(join(root, 'recovery-artifacts-v1', publication.artifactKey)), expected)
    assert.equal(publication.outputDigest, createHash('sha256').update(expected).digest('hex'))
    assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).contentSha256, sha)
    assert.equal(createHash('sha256').update(gif).digest('hex'), sha)
    const { retireSupersededPublications } = await import('../src/modules/recovery/retention.js')
    await retireSupersededPublications(undefined)
    assert.equal((await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: claim.job.id } })).artifactKey, publication.artifactKey)
    await prisma.file.update({ where: { id: file.id }, data: { checksum: 'new fixture version' } })
    await retireSupersededPublications(undefined)
    const retired = await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: claim.job.id } })
    assert.equal(retired.status, 'SUPERSEDED')
    assert.equal(retired.artifactKey, null)
  } finally {
    await prisma.user.delete({ where: { id: owner.id } })
    await rm(root, { recursive: true, force: true })
  }
})

test.skipIf(!testDatabase)('backfill only registers failures for the still-current source', async () => {
  const { backfillRecoveryFailures } = await import('../src/modules/recovery/backfill.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const createFile = () => prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'x', mimeType: 'application/octet-stream', sizeBytes: 10n, contentSha256: 'a'.repeat(64) } })
    const current = await createFile()
    const stale = await createFile()
    for (const file of [current, stale]) {
      await prisma.compressionJob.create({ data: { fileId: file.id, userId: owner.id, sourceVersion: sourceVersion(file),
        task: 'video', mode: 'auto', status: 'skipped', originalBytes: file.sizeBytes,
        mimeType: file.mimeType, errorCode: 'RECOVERY_FAILED' } })
    }
    await prisma.file.update({ where: { id: stale.id }, data: { checksum: 'changed' } })
    assert.equal(await backfillRecoveryFailures({ limit: 20 }), null)
    assert.equal(await prisma.mediaRecoveryJob.count({ where: { fileId: stale.id } }), 0)
    const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: current.id } })
    assert.equal(job.priority, -10)
    assert.equal(job.status, 'QUEUED')
    await backfillRecoveryFailures({ limit: 20 })
    assert.equal(await prisma.mediaRecoveryJob.count({ where: { fileId: current.id } }), 1)
  } finally {
    await prisma.user.delete({ where: { id: owner.id } })
  }
})

async function runLocalSandboxWorker(root: string, fileId: string) {
  const { startRecoveryWorker } = await import('../src/modules/recovery/runtime.js')
  const { setTimeout: wait } = await import('node:timers/promises')
  const shutdown = new AbortController()
  const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(10_000)])
  const worker = startRecoveryWorker({ root, signal, policy: { profiles: new Set(['png']), partialGif: false },
    wait: async (ms, until) => {
      try { await wait(ms, undefined, { signal: until }) } catch (error) { if (!until.aborted) throw error }
    } })
  async function observe() {
    while (!signal.aborted) {
      const job = await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId } })
      if (job.status === 'READY' || job.status === 'UNAVAILABLE') return job
      await wait(25, undefined, { signal })
    }
    throw new Error('Local recovery worker did not publish')
  }
  try {
    return await Promise.race([observe(), worker.then(() => { throw new Error('Local recovery worker exited early') })])
  } finally {
    shutdown.abort()
    await worker
  }
}

test.skipIf(!testDatabase)('pending S3 upload reaches private publication and original attachment through the local sandbox worker', async () => {
  const express = (await import('express')).default
  const { streamOriginalAttachment } = await import('../src/modules/files/file-route-preview.js')
  const { issueOriginalAttachment, issuePreview } = await import('../src/modules/renditions/session.js')
  const { deliverRecovery } = await import('../src/modules/recovery/delivery.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
  const { createServer } = await import('node:http')
  const { once } = await import('node:events')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { executeRecoveryJob } = await import('../src/modules/recovery/execute.js')
  const { verifyFileContent } = await import('../src/modules/uploads/content-verification.js')
  const { renderPresentation } = await import('../src/modules/recovery/presentation.js')
  const root = await mkdtemp(join(tmpdir(), 'recovery-s3-fixture-'))
  const sharp = (await import('sharp')).default
  const oldRoot = process.env.MEDIA_RECOVERY_DIRECTORY
  process.env.MEDIA_RECOVERY_DIRECTORY = root
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ace0' } }).png().toBuffer()
  const original = png.subarray(0, -12)
  const digest = createHash('sha256').update(original).digest('hex')
  let objectPath = ''
  let reads = 0
  let revision: string | null = '"one"'
  let changeWeakSource = false
  const upstream = createServer((req, res) => {
    if (new URL(req.url ?? '/', 'http://localhost').pathname !== objectPath) return res.writeHead(404).end()
    const headers = { ...(revision !== null ? { ETag: revision } : {}), 'Content-Type': 'application/octet-stream', 'Content-Length': original.length }
    if (req.method === 'HEAD') return res.writeHead(200, headers).end()
    if (revision !== '"one"') {
      if (req.headers.range !== undefined || req.headers['if-match'] !== undefined) return res.writeHead(412).end()
      reads += 1
      const body = changeWeakSource && reads > 2 ? Buffer.alloc(original.length, 0x33) : original
      return res.writeHead(200, headers).end(body)
    }
    if (req.headers['if-match'] !== revision) return res.writeHead(412).end()
    if (req.headers.range === undefined) {
      reads += 1
      return res.writeHead(200, headers).end(original)
    }
    if (req.headers.range !== `bytes=0-${original.length - 1}`) return res.writeHead(412).end()
    reads += 1
    return res.writeHead(206, { ...headers, 'Content-Range': `bytes 0-${original.length - 1}/${original.length}` }).end(original)
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const bound = upstream.address()
  assert.ok(bound && typeof bound !== 'string')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  const app = express()
  app.get('/files/preview/:token/recovery/:artifactKey', deliverRecovery)
  app.get('/files/original-attachment/:token', streamOriginalAttachment)
  app.use(errorMiddleware)
  const api = app.listen(0, '127.0.0.1')
  await once(api, 'listening')
  const apiBound = api.address()
  assert.ok(apiBound && typeof apiBound !== 'string')
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
    await prisma.s3StorageConfig.create({ data: { userId: owner.id, connectedAccountId: account.id, name: 'Fixture',
      bucket: 'fixture', region: 'us-east-1', endpoint: `http://127.0.0.1:${bound.port}`,
      accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
    for (const [etag, changed] of [['"one"', false], ['""', false], ['W/"weak"', false], [null, false], [null, true]] as const) {
      revision = etag
      changeWeakSource = changed
      reads = 0
      const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id,
        provider: 's3', providerFileId: randomUUID(), name: 'fixture', mimeType: 'application/octet-stream',
        sizeBytes: BigInt(original.length), pendingSha256: digest, verifyAfter: new Date(), checksum: etag === '"one"' ? etag : null } })
      objectPath = `/fixture/${file.providerFileId}`
      await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
      assert.equal(await claimRecoveryJob(15_000), null)
      await verifyFileContent(file, AbortSignal.timeout(10_000))
      async function runStagedClaim() {
        const claim = await claimRecoveryJob(15_000)
        assert.ok(claim)
        await executeRecoveryJob({ root, claim, signal: AbortSignal.timeout(10_000), render: renderPresentation })
        return await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: claim.job.id } })
      }
      const job = etag === null && !changed ? await runLocalSandboxWorker(root, file.id) : await runStagedClaim()
      assert.equal(job.outcome, changed ? 'UNAVAILABLE' : 'REPAIRED', `${job.stage}:${job.reasonCode}:${reads}`)
      if (changed) {
        assert.equal(job.reasonCode, 'SOURCE_CHANGED')
        assert.equal(job.artifactKey, null)
      }
      assert.equal(reads, 3)
      if (etag === null && !changed) {
        const session = await prisma.userSession.create({ data: { userId: owner.id,
          refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 60_000) } })
        const current = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
        const base: string = `http://127.0.0.1:${apiBound.port}`
        assert.ok(job.artifactKey)
        const playback = `${base}${issuePreview(current, session.id).path}/recovery/${job.artifactKey}`
        const preview = await fetch(playback)
        assert.equal(preview.status, 200)
        assert.equal(preview.headers.get('content-type'), 'image/png')
        const pixels = await sharp(Buffer.from(await preview.arrayBuffer())).raw().toBuffer()
        assert.deepEqual(pixels, await sharp(png).raw().toBuffer())
        const url: string = `${base}${issueOriginalAttachment(current, session.id).path}`
        const response: Response = await fetch(url)
        assert.equal(response.status, 200)
        assert.match(response.headers.get('content-disposition') ?? '', /^attachment;/)
        assert.equal(response.headers.get('cache-control'), 'private, no-store')
        assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), digest)
        assert.equal(reads, 4)
        await prisma.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } })
        const revokedPreview = await fetch(playback)
        assert.equal(revokedPreview.status, 404)
        await revokedPreview.arrayBuffer()
        const rejected = await fetch(url)
        assert.equal(rejected.status, 404)
        await rejected.arrayBuffer()
        assert.equal(reads, 4)
      }
    }
  } finally {
    if (oldRoot === undefined) delete process.env.MEDIA_RECOVERY_DIRECTORY
    else process.env.MEDIA_RECOVERY_DIRECTORY = oldRoot
    api.closeAllConnections()
    await new Promise<void>(resolve => api.close(() => resolve()))
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    await prisma.user.delete({ where: { id: owner.id } })
    await rm(root, { recursive: true, force: true })
  }
}, 30_000)


test.skipIf(!testDatabase)('disabled format or partial outcome stays deferred until its matching setting is enabled', async () => {
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'fixture', mimeType: 'image/gif', sizeBytes: 60n, contentSha256: 'a'.repeat(64) } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    const unrelated = { profiles: new Set(['png']), partialGif: false }
    const matching = { profiles: new Set(['gif']), partialGif: false }
    const first = await claimRecoveryJob(5000, { policy: unrelated })
    assert.ok(first)
    await finishRecoveryJob(first, { kind: 'profile', reasonCode: 'RECOVERY_PROFILE_DISABLED', detectedFormat: 'gif', detectedKind: 'image' })
    assert.equal(await claimRecoveryJob(5000, { policy: unrelated }), null)
    assert.equal(await claimRecoveryJob(5000, { policy: unrelated }), null)
    const next = await claimRecoveryJob(5000, { policy: matching })
    assert.ok(next)
    assert.equal(next.job.attempt, 1)
    await finishRecoveryJob(next, { kind: 'profile', reasonCode: 'RECOVERY_PARTIAL_GIF_DISABLED', detectedFormat: 'gif', detectedKind: 'image' })
    assert.equal(await claimRecoveryJob(5000, { policy: matching }), null)
    const last = await claimRecoveryJob(5000, { policy: { ...matching, partialGif: true } })
    assert.ok(last)
    assert.equal(last.job.attempt, 1)
  } finally { await prisma.user.delete({ where: { id: owner.id } }) }
})


test.skipIf(!testDatabase)('verification completed during a pause can resume only the same enrolled generation', async () => {
  const { resumeVerifiedRecoveryJobs, sourceVerifiedInTransaction } = await import('../src/modules/recovery/job.js')
  const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
  try {
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    for (const changed of [false, true]) {
      const digest = 'a'.repeat(64)
      const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
        providerFileId: randomUUID(), name: 'fixture', mimeType: 'image/gif', sizeBytes: 60n, pendingSha256: digest } })
      await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
      await prisma.$transaction(async tx => {
        const verified = await tx.file.update({ where: { id: file.id }, data: { pendingSha256: null, contentSha256: digest,
          ...(changed ? { checksum: 'new-generation' } : {}) } })
        await sourceVerifiedInTransaction(tx, { file: verified, enabled: false })
      })
      assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, 'WAITING_SOURCE')
      await resumeVerifiedRecoveryJobs(undefined)
      assert.equal((await prisma.mediaRecoveryJob.findFirstOrThrow({ where: { fileId: file.id } })).status, changed ? 'WAITING_SOURCE' : 'QUEUED')
    }
  } finally { await prisma.user.delete({ where: { id: owner.id } }) }
})
