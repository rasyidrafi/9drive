import { afterAll, test } from 'bun:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'

const database = process.env.RECOVERY_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
  assert.match(url.pathname, /^\/recovery_job_test\w*$/)
  assert.equal(url.search, '')
}
Object.assign(process.env, {
  DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4), MEDIA_RECOVERY_ENABLED: 'true',
})
const { prisma } = await import('../src/config/prisma.js')
afterAll(async () => { await prisma.$disconnect() })

// Same wrapped-duration and truncated moov fixture used by recovery-video.test.ts.
function wrapEncodedMovie(original: Buffer): Buffer {
  const movie = Buffer.from(original)
  const stts = movie.indexOf('stts') + 4
  assert.equal(movie.readUInt32BE(stts + 4), 1)
  assert.equal(movie.readUInt32BE(stts + 8), 932)
  const total = 51_829_551_774n
  const step = Number(total / 932n)
  const remainder = Number(total % 932n)
  const extra = Buffer.alloc(8)
  extra.writeUInt32BE(remainder, 0)
  extra.writeUInt32BE(step + 1, 4)
  movie.writeUInt32BE(2, stts + 4)
  movie.writeUInt32BE(932 - remainder, stts + 8)
  movie.writeUInt32BE(step, stts + 12)
  const mdhd = movie.indexOf('mdhd') + 4
  assert.equal(movie.readUInt32BE(mdhd), 0)
  movie.writeUInt32BE(1_000_000_000, mdhd + 12)
  movie.writeUInt32BE(Number(total % (1n << 32n)), mdhd + 16)
  for (const [box, duration] of [['mvhd', 16], ['tkhd', 20], ['elst', 8]] as const) {
    movie.writeUInt32BE(290, movie.indexOf(box) + 4 + duration)
  }
  for (const box of ['trak', 'mdia', 'minf', 'stbl', 'stts']) {
    const pos = movie.indexOf(box) - 4
    movie.writeUInt32BE(movie.readUInt32BE(pos) + extra.length, pos)
  }
  movie.writeUInt32BE(2_458_974_315, movie.indexOf('moov') - 4)
  return Buffer.concat([movie.subarray(0, stts + 16), extra, movie.subarray(stts + 16)])
}

test.skipIf(!database)('pinned remote worker repairs PNG and BMFF and serves playback and original', async () => {
  const express = (await import('express')).default
  const sharp = (await import('sharp')).default
  const { workerRecoveryPolicy } = await import('../src/config/recovery.js')
  const { enqueueRecoveryInTransaction, claimRecoveryJob } = await import('../src/modules/recovery/job.js')
  const { executeRecoveryJob } = await import('../src/modules/recovery/execute.js')
  const { RecoveryBridge } = await import('../src/modules/recovery/remote-bridge.js')
  const { recoveryRouter } = await import('../src/modules/recovery/remote.routes.js')
  const { runRemoteAttempt } = await import('../src/modules/recovery/remote-client.js')
  const { authenticateRecoveryWorker, pinnedRecoveryWorker, authorizeRecoveryPublication } = await import('../src/modules/recovery/remote-auth.js')
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const { streamOriginalAttachment } = await import('../src/modules/files/file-route-preview.js')
  const { issueOriginalAttachment, issuePreview } = await import('../src/modules/renditions/session.js')
  const { deliverRecovery } = await import('../src/modules/recovery/delivery.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { createServer } = await import('node:http')
  const root = await mkdtemp(join(tmpdir(), 'recovery-remote-e2e-'))
  const workerRoot = await mkdtemp(join(tmpdir(), 'recovery-remote-worker-'))
  const token = randomUUID()
  const oldEnv = { ...process.env }
  process.env.MEDIA_RECOVERY_DIRECTORY = root
  process.env.MEDIA_RECOVERY_REMOTE_TASKS = 'image.recovery,video.recovery'
  let original = Buffer.alloc(0)
  const upstream = createServer((req, res) => {
    const headers = { 'Content-Length': original.length, 'Content-Type': 'application/octet-stream', ETag: '"fixture"' }
    if (req.method === 'HEAD') return res.writeHead(200, headers).end()
    return res.writeHead(200, headers).end(original)
  }).listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const upstreamAddress = upstream.address()
  assert.ok(upstreamAddress && typeof upstreamAddress !== 'string')
  const bridge = new RecoveryBridge()
  const app = express()
  app.use('/', recoveryRouter(bridge, authenticateRecoveryWorker))
  app.get('/files/preview/:token/recovery/:artifactKey', deliverRecovery)
  app.get('/files/original-attachment/:token', streamOriginalAttachment)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}`
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)])
  let ownerId: string | undefined
  let worker: Promise<boolean> | undefined
  try {
    // Claiming is global: never consume another test's or a real deployment's work.
    assert.equal(await prisma.mediaRecoveryJob.count(), 0, 'use an empty disposable recovery test database')
    const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ace0' } }).png().toBuffer()
    const owner = await prisma.user.create({ data: { name: 'test', email: `${randomUUID()}@example.test`, passwordHash: 'test' } })
    ownerId = owner.id
    const registered = await prisma.registeredWorker.create({ data: { userId: owner.id, name: 'fixture', status: 'active',
      grants: [], credentialHash: tokenHash(token), processingGrants: ['image.rendition', 'video.rendition'] } })
    process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = registered.id
    await assert.rejects(authenticateRecoveryWorker('wrong-token'))
    await prisma.registeredWorker.update({ where: { id: registered.id }, data: { processingGrants: ['image.rendition'] } })
    await assert.rejects(pinnedRecoveryWorker())
    assert.deepEqual((await authenticateRecoveryWorker(token)).tasks, ['image.recovery'])
    await prisma.registeredWorker.update({ where: { id: registered.id }, data: { processingGrants: ['image.rendition', 'video.rendition'] } })
    const pinned = await pinnedRecoveryWorker()
    assert.equal((await authenticateRecoveryWorker(token)).workerId, registered.id)
    const account = await prisma.connectedAccount.create({ data: { userId: owner.id, provider: 's3',
      providerAccountId: randomUUID(), email: 'test@example.test', scopes: [] } })
    await prisma.storageAccount.create({ data: { connectedAccountId: account.id } })
    await prisma.s3StorageConfig.create({ data: { userId: owner.id, connectedAccountId: account.id, name: 'Fixture',
      bucket: 'fixture', region: 'us-east-1', endpoint: `http://127.0.0.1:${upstreamAddress.port}`,
      accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
    const session = await prisma.userSession.create({ data: { userId: owner.id, refreshTokenHash: randomUUID(),
      expiresAt: new Date(Date.now() + 120_000) } })
    const videoPath = join(root, 'fixture.mp4')
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=18', '-frames:v', '932',
      '-c:v', 'libx264', '-threads', '1', '-bf', '0', '-pix_fmt', 'yuv420p', '-video_track_timescale', '18000', videoPath])
    const video = wrapEncodedMovie(await readFile(videoPath))
    for (const [format, input, mime] of [['png', png.subarray(0, -12), 'image/png'], ['bmff', video, 'video/mp4']] as const) {
    original = Buffer.from(input)
    const originalCopy = Buffer.from(original)
    const digest = createHash('sha256').update(original).digest('hex')
    const file = await prisma.file.create({ data: { userId: owner.id, connectedAccountId: account.id, provider: 's3',
      providerFileId: randomUUID(), name: 'fixture', mimeType: 'application/octet-stream',
      sizeBytes: BigInt(original.length), contentSha256: digest } })
    await prisma.$transaction(tx => enqueueRecoveryInTransaction(tx, { file, enabled: true }))
    const policy = workerRecoveryPolicy({ MEDIA_RECOVERY_PROFILES: format })
    const claim = await claimRecoveryJob(60_000, { policy })
    assert.ok(claim)
    assert.equal(claim.job.fileId, file.id)
    let rechecks = 0
    worker = (async () => {
      while (!signal.aborted) {
        if (await runRemoteAttempt({ url, token, root: workerRoot, policy, signal })) return true
        await delay(25, undefined, { signal })
      }
      return false
    })()
    const execution = executeRecoveryJob({ root, claim, signal, policy, render: bridge.render,
      authorizePublication: (tx, ownerId) => authorizeRecoveryPublication(tx, { pinned, ownerId }),
      openGeneration: async () => ({ conditional: false, asset: {
        mimeType: file.mimeType, size: file.sizeBytes,
        open: async (start, end) => Readable.from([original.subarray(Number(start), Number(end + 1n))]),
      }, recheck: async () => { rechecks += 1 } }) })
    const [, attempted] = await Promise.all([execution, worker])
    assert.equal(attempted, true)
    const job = await prisma.mediaRecoveryJob.findUniqueOrThrow({ where: { id: claim.job.id } })
    assert.equal(job.status, 'READY', `${format}:${job.stage}:${job.reasonCode}`)
    assert.equal(job.outcome, 'REPAIRED')
    assert.equal(job.outputMime, mime)
    assert.ok(job.artifactKey)
    const artifact = await readFile(join(root, 'recovery-artifacts-v1', job.artifactKey))
    assert.equal(job.outputDigest, createHash('sha256').update(artifact).digest('hex'))
    assert.equal(job.outputBytes, BigInt(artifact.length))
    if (format === 'png') assert.deepEqual(await sharp(artifact).raw().toBuffer(), await sharp(png).raw().toBuffer())
    else {
      assert.ok(artifact.indexOf('moov') < artifact.indexOf('mdat'))
      execFileSync('ffmpeg', ['-v', 'error', '-i', join(root, 'recovery-artifacts-v1', job.artifactKey), '-f', 'null', '-'])
    }
    assert.equal(rechecks, 1)
    const current = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
    assert.equal(current.contentSha256, digest)
    assert.equal(current.sizeBytes, BigInt(original.length))
    assert.equal(current.providerFileId, file.providerFileId)
    assert.deepEqual(original, originalCopy)
    const playback = await fetch(`${url}${issuePreview(current, session.id).path}/recovery/${job.artifactKey}`)
    assert.equal(playback.status, 200)
    assert.equal(playback.headers.get('content-type'), mime)
    assert.deepEqual(Buffer.from(await playback.arrayBuffer()), artifact)
    const attachment = await fetch(`${url}${issueOriginalAttachment(current, session.id).path}`)
    assert.equal(attachment.status, 200)
    assert.match(attachment.headers.get('content-disposition') ?? '', /^attachment;/)
    assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), originalCopy)
    }
  } finally {
    stop.abort()
    if (worker) await worker.catch(() => {})
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    upstream.closeAllConnections()
    await new Promise<void>(resolve => upstream.close(() => resolve()))
    if (ownerId) await prisma.user.deleteMany({ where: { id: ownerId } })
    await rm(root, { recursive: true, force: true })
    await rm(workerRoot, { recursive: true, force: true })
    for (const key of ['MEDIA_RECOVERY_DIRECTORY', 'MEDIA_RECOVERY_REMOTE_TASKS', 'MEDIA_RECOVERY_REMOTE_WORKER_ID']) {
      if (oldEnv[key] === undefined) delete process.env[key]
      else process.env[key] = oldEnv[key]
    }
  }
}, 130_000)
