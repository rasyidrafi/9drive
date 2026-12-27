import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { z } from 'zod'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { type GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { MediaJob } from '@prisma/client'
import sharp from 'sharp'

// Run against an empty, migrated disposable database; the built-in can claim across owners.
test.skipIf(!process.env.MEDIA_TEST_DATABASE_URL)('worker protocol: MySQL, authenticated HTTP, external priority, image and video delivery', async () => {
  const db = new URL(process.env.MEDIA_TEST_DATABASE_URL!)
  assert.equal(db.pathname, '/media_verify')
  assert.equal(db.hostname, '127.0.0.1')
  const dir = await mkdtemp(join(tmpdir(), 'media-system-'))
  const secret = randomBytes(32).toString('hex')
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), MEDIA_WORKER_TOKEN: secret, MEDIA_OUTPUT_DIR: dir, AI_ENABLED: 'false' })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { MediaWorkerClient } = await import('../src/modules/media-renderer/client.js')
  const { processMediaJob } = await import('../src/scripts/media-worker.js')
  const { enqueue } = await import('../src/modules/media/queue.js')
  const { MEDIA_FORMATS } = await import('../src/modules/media-renderer/renderer.js')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID()
  onTestFinished(async () => {
    server.close()
    await prisma.mediaPolicy.deleteMany({ where: { userId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    await rm(dir, { recursive: true, force: true })
  })
  assert.equal(await prisma.user.count(), 0, 'requires an empty test database')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const user = await prisma.user.create({ data: { id: userId, name: 'Media test', role: 'admin', email: 'test@example.invalid', passwordHash: 'unused' } })
  const session = await prisma.userSession.create({ data: { userId, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 120_000) } })
  const auth = { Authorization: `Bearer ${signAccessToken({ sub: user.id, sid: session.id })}` }
  const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: 'fixture', email: user.email, scopes: [] } })
  await prisma.s3StorageConfig.create({ data: { userId, connectedAccountId: account.id, name: 'Fixture', bucket: 'fixture', region: 'us-east-1',
    accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
  const sources = new Map([
    ['image/png', await sharp({ create: { width: 720, height: 360, channels: 3, background: 'red' } }).png().toBuffer()],
    ['video/mp4', execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','color=green:s=320x240:d=1','-c:v','libx264','-movflags','frag_keyframe+empty_moov','-f','mp4','pipe:1'])],
  ])
  let reads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async ({ input }: GetObjectCommand) => {
    reads++
    assert.ok(typeof input.Key === 'string')
    const bytes = sources.get(input.Key)!
    if (!input.Range) return { $metadata: { httpStatusCode: 200 }, Body: Readable.from([bytes]), ContentLength: bytes.length }
    const [start, end] = input.Range.slice(6).split('-').map(Number)
    const data = bytes.subarray(start, end + 1)
    return { $metadata: { httpStatusCode: 206 }, Body: Readable.from([data]), ContentLength: data.length,
      ContentRange: `bytes ${start}-${end}/${bytes.length}` }
  })
  const create = await fetch(`${base}/system/media/workers`, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ trusted: true, name: 'External image', tasks: ['image.thumbnail'], maxConcurrency: 1 }) })
  assert.ok(create.ok, `registration ${create.status}`)
  const { token, worker } = z.object({ token: z.string(), worker: z.object({ id: z.string() }) }).parse(await create.json())
  const workerUrl = `${base}/worker/v2/media`
  const builtin = new MediaWorkerClient(workerUrl, secret)
  const external = new MediaWorkerClient(workerUrl, token)
  const signal = AbortSignal.timeout(60_000)
  await builtin.heartbeat({ formats: MEDIA_FORMATS, signal })
  delete process.env.MEDIA_WORKER_TOKEN
  try {
    await external.heartbeat({ formats: ['image/png'], signal })
    await assert.rejects(builtin.heartbeat({ formats: MEDIA_FORMATS, signal }))
  } finally {
    process.env.MEDIA_WORKER_TOKEN = secret
  }
  const { thumbnailVersion } = await import('../src/modules/media/version.js')
  let firstETag = ''
  for (const [mimeType, bytes] of sources) {
    const file = await prisma.file.create({ data: { userId, connectedAccountId: account.id, provider: 's3', providerFileId: mimeType,
      name: 'fixture', mimeType, sizeBytes: bytes.length } })
    await Promise.all([enqueue({ file, priority: 50 }), enqueue({ file, priority: 10 })])
    assert.equal(await prisma.mediaJob.count({ where: { fileId: file.id } }), 1)
    const url = `${base}/files/${file.id}/thumbnail?v=${thumbnailVersion(file)}`
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await fetch(url, { headers: auth })).status, 202)
    const image = mimeType === 'image/png'
    const client = image ? external : builtin
    assert.equal(await (image ? builtin : external).claim(signal), null)
    const job = await client.claim(signal)
    assert.ok(job, `claim ${mimeType}`)
    assert.equal(await client.claim(signal), null)
    await processMediaJob(client, { job, shutdown: signal })
    const row = await prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(row.status, 'completed', `${mimeType}: ${row.errorCode}`)
    const before = reads
    const response = await fetch(url, { headers: auth })
    assert.equal(response.status, 200)
    const output = await sharp(Buffer.from(await response.arrayBuffer())).metadata()
    assert.equal(output.format, 'webp')
    assert.ok(output.width! <= 384 && output.height! <= 384)
    const etag = response.headers.get('etag')
    assert.ok(etag)
    if (image) firstETag = etag
    const headers = { ...auth, 'If-None-Match': etag }
    const renamed = await prisma.file.update({ where: { id: file.id }, data: { name: 'renamed', starred: true } })
    assert.equal(thumbnailVersion(renamed), thumbnailVersion(file))
    const warm = await fetch(url, { headers })
    assert.equal(warm.status, 304)
    assert.equal((await warm.arrayBuffer()).byteLength, 0)
    await prisma.file.update({ where: { id: file.id }, data: { status: 'deleted', deletedAt: new Date() } })
    assert.equal((await fetch(url, { headers })).status, 404)
    await prisma.file.update({ where: { id: file.id }, data: { status: 'active', deletedAt: null } })
    assert.equal((await fetch(url, { headers })).status, 304)
    assert.equal(await prisma.mediaJob.count({ where: { fileId: file.id } }), 1)
    assert.equal(reads, before)
    assert.ok(before > 0)
    await assert.rejects(client.renew(job, signal))
  }
  const overview = await fetch(`${base}/system/media/overview`, { headers: auth })
  assert.equal(overview.status, 200)
  const dashboard = z.object({
    counts: z.object({ completed: z.number() }), workers: z.array(z.object({ online: z.boolean() })),
    outputBytes: z.number(), thumbnailBytes: z.object({ images: z.string(), videos: z.string(), faces: z.string(), total: z.string() }),
    faceThumbnailsEnabled: z.boolean(),
  }).passthrough().parse(await overview.json())
  assert.equal(dashboard.counts.completed, 2)
  assert.equal(dashboard.workers[0].online, true)
  assert.ok(dashboard.outputBytes > 0)
  const stored = await prisma.mediaJob.findMany({ where: { userId }, select: { task: true, outputBytes: true } })
  const imageBytes = stored.filter(row => row.task === 'image.thumbnail').reduce((n, row) => n + (row.outputBytes ?? 0), 0)
  const videoBytes = stored.filter(row => row.task === 'video.thumbnail').reduce((n, row) => n + (row.outputBytes ?? 0), 0)
  assert.deepEqual(dashboard.thumbnailBytes, {
    images: String(imageBytes), videos: String(videoBytes), faces: '0', total: String(imageBytes + videoBytes),
  })
  assert.equal(dashboard.faceThumbnailsEnabled, false)
  assert.ok(!JSON.stringify(dashboard).includes(token))
  const photo = await prisma.file.findFirstOrThrow({ where: { userId, mimeType: 'image/png' } })
  const replacement = await prisma.file.update({ where: { id: photo.id }, data: { checksum: 'changed' } })
  const oldHeaders = { ...auth, 'If-None-Match': firstETag }
  const photoUrl = `${base}/files/${photo.id}/thumbnail?v=`
  assert.equal((await fetch(photoUrl + thumbnailVersion(photo), { headers: oldHeaders })).status, 409)
  await enqueue({ file: replacement, priority: 50 })
  const race = await Promise.all([external.claim(signal), external.claim(signal)])
  assert.equal(race.filter(Boolean).length, 1)
  const lost = race.find(job => job !== null)!
  const pause = await fetch(`${base}/system/media/workers/${worker.id}`, { method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) })
  assert.equal(pause.status, 204)
  await assert.rejects(external.renew(lost, signal))
  const fallback = await builtin.claim(signal)
  assert.equal(fallback?.id, lost.id)
  assert.notEqual(fallback?.lease, lost.lease)
  await processMediaJob(builtin, { job: fallback!, shutdown: signal })
  const completed = await prisma.mediaJob.findUniqueOrThrow({ where: { id: lost.id } })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.workerId, 'builtin')
  // Even identical output bytes on a new source revision require a new validator.
  const currentUrl = photoUrl + thumbnailVersion(replacement)
  const changed = await fetch(currentUrl, { headers: oldHeaders })
  assert.equal(changed.status, 200)
  assert.notEqual(changed.headers.get('etag'), firstETag)
  await changed.arrayBuffer()
  await prisma.userSession.update({ where: { id: session.id }, data: { revokedAt: new Date() } })
  const denied = await fetch(currentUrl, { headers: { ...auth, 'If-None-Match': '*' } })
  assert.equal(denied.status, 401)
  assert.match(denied.headers.get('cache-control') ?? '', /no-store/)
})

async function setupTrust(sources: Map<string, Buffer>) {
  const db = new URL(process.env.MEDIA_TEST_DATABASE_URL!)
  assert.equal(db.pathname, '/media_verify')
  assert.equal(db.hostname, '127.0.0.1')
  const dir = await mkdtemp(join(tmpdir(), 'media-trust-'))
  const secret = randomBytes(32).toString('hex')
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), MEDIA_WORKER_TOKEN: secret, MEDIA_OUTPUT_DIR: dir, AI_ENABLED: 'false' })
  const [
    { prisma }, { app }, { encryptText }, { signAccessToken }, { MediaWorkerClient }, { MEDIA_FORMATS },
    { thumbnailVersion }, { runMediaQueueBatch }, { readOutput, cleanupOutputs }, { processMediaJob },
  ] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/app.js'), import('../src/utils/crypto.js'),
    import('../src/utils/jwt.js'), import('../src/modules/media-renderer/client.js'),
    import('../src/modules/media-renderer/renderer.js'), import('../src/modules/media/version.js'),
    import('../src/modules/media/queue.js'), import('../src/modules/media/storage.js'),
    import('../src/scripts/media-worker.js'),
  ])
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const workerUrl = `${base}/worker/v2/media`
  const userId = randomUUID()
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await prisma.mediaPolicy.deleteMany({ where: { userId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.mediaRuntime.deleteMany({ where: { id: 'builtin' } })
    await prisma.$disconnect()
    await rm(dir, { recursive: true, force: true })
  })
  const user = await prisma.user.create({ data: {
    id: userId, name: 'External trust test', role: 'admin', email: `${userId}@example.invalid`, passwordHash: 'unused',
  } })
  const session = await prisma.userSession.create({ data: {
    userId, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 120_000),
  } })
  const auth = { Authorization: `Bearer ${signAccessToken({ sub: user.id, sid: session.id })}` }
  const account = await prisma.connectedAccount.create({ data: {
    userId, provider: 's3', providerAccountId: `trust-${userId}`, email: user.email, scopes: [],
  } })
  await prisma.s3StorageConfig.create({ data: {
    userId, connectedAccountId: account.id, name: 'Fixture', bucket: 'fixture', region: 'us-east-1',
    accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused'),
  } })
  let reads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async ({ input }: GetObjectCommand) => {
    reads++
    const bytes = sources.get(String(input.Key))
    if (!bytes) throw new Error('unexpected provider read')
    if (!input.Range) return { $metadata: { httpStatusCode: 200 }, Body: Readable.from([bytes]), ContentLength: bytes.length }
    const match = /^bytes=(\d+)-(\d+)$/.exec(String(input.Range))
    assert.ok(match, 'unexpected provider range')
    const start = Number(match[1])
    const end = Number(match[2])
    const data = bytes.subarray(start, end + 1)
    return { $metadata: { httpStatusCode: 206 }, Body: Readable.from([data]), ContentLength: data.length,
      ContentRange: `bytes ${start}-${end}/${bytes.length}` }
  })
  async function registerWorker(name: string, tasks: string[], maxConcurrency = 1) {
    const response = await fetch(`${base}/system/media/workers`, { method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trusted: true, name, tasks, maxConcurrency }) })
    assert.ok(response.ok, `worker registration ${response.status}`)
    const created = await response.json() as { token: string; worker: { id: string } }
    return { worker: created.worker, token: created.token,
      client: new MediaWorkerClient(workerUrl, created.token) }
  }
  function createFile(name: string, mimeType: string, key: string, bytes: Buffer) {
    return prisma.file.create({ data: {
      userId, connectedAccountId: account.id, provider: 's3', providerFileId: key,
      name, mimeType, sizeBytes: BigInt(bytes.length),
    } })
  }
  return {
    base, workerUrl, dir, prisma, auth, userId, createFile, registerWorker,
    builtin: new MediaWorkerClient(workerUrl, secret), reads: () => reads,
    MEDIA_FORMATS, thumbnailVersion, runMediaQueueBatch, readOutput, cleanupOutputs, processMediaJob,
  }
}

test.skipIf(!process.env.MEDIA_TEST_DATABASE_URL)('external trust: intentionally plain external results are published once with zero duplicate work', async () => {
  const colorfulVideo = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=2',
    '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  const animatedImage = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=5:d=2',
    '-f', 'gif', 'pipe:1'])
  // Deliberately unrepresentative but valid single-frame WebPs, including transparency.
  const plainVideo = await sharp({ create: { width: 64, height: 64, channels: 4,
    background: { r: 8, g: 8, b: 8, alpha: 1 } } }).webp({ quality: 75 }).toBuffer()
  const plainImage = await sharp({ create: { width: 32, height: 32, channels: 4,
    background: { r: 0, g: 0, b: 0, alpha: 0 } } }).webp({ quality: 75 }).toBuffer()
  const sources = new Map([['trust-video', colorfulVideo], ['trust-gif', animatedImage]])
  const h = await setupTrust(sources)
  const signal = AbortSignal.timeout(60_000)
  const external = await h.registerWorker('Trusted external', ['image.thumbnail', 'video.thumbnail'], 2)
  await h.builtin.heartbeat({ formats: h.MEDIA_FORMATS, signal, capacity: 4 })
  await external.client.heartbeat({ formats: ['video/mp4', 'image/gif'], signal, capacity: 2 })
  const snapshots: Array<{ id: string; fileId: string; outputKey: string; outputBytes: number; updatedAt: Date; plain: Buffer }> = []
  let builtinClaimed = 0
  for (const item of [
    { mimeType: 'video/mp4', key: 'trust-video', bytes: colorfulVideo, plain: plainVideo, task: 'video.thumbnail' },
    { mimeType: 'image/gif', key: 'trust-gif', bytes: animatedImage, plain: plainImage, task: 'image.thumbnail' },
  ]) {
    const file = await h.createFile(`fixture-${item.key}`, item.mimeType, item.key, item.bytes)
    const url = `${h.base}/files/${file.id}/thumbnail?v=${h.thumbnailVersion(file)}`
    const unauth = await fetch(url)
    assert.equal(unauth.status, 401)
    assert.equal(unauth.headers.get('cache-control'), 'private, no-store')
    await unauth.arrayBuffer()
    const pending = await fetch(url, { headers: h.auth })
    assert.equal(pending.status, 202)
    assert.equal(pending.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await pending.json(), { status: 'pending' })
    assert.equal(h.reads(), 0, 'queueing must not read the original')
    const queued = await h.prisma.mediaJob.findFirstOrThrow({ where: { fileId: file.id } })
    assert.equal(queued.status, 'queued')
    assert.equal(queued.task, item.task)
    // External-first routing must keep the online built-in off a compatible external job.
    const builtinBeforeExternal = await h.builtin.claim(signal)
    if (builtinBeforeExternal) builtinClaimed++
    assert.equal(builtinBeforeExternal, null)
    const job = await external.client.claim(signal)
    assert.ok(job, `external claim ${item.mimeType}`)
    assert.equal(job.id, queued.id)
    assert.equal(job.task, item.task)
    assert.equal(job.mimeType, item.mimeType)
    assert.equal(h.reads(), 0, 'claiming must not read the original')
    const builtinAfterClaim = await h.builtin.claim(signal)
    if (builtinAfterClaim) builtinClaimed++
    assert.equal(builtinAfterClaim, null)
    assert.equal(await external.client.claim(signal), null, 'one job, one lease')
    // Snapshot the provider counter immediately before the external submission.
    const readsBeforeSubmission = h.reads()
    await external.client.result(job, { output: item.plain, signal })
    assert.equal(h.reads(), readsBeforeSubmission, 'submission must not read the original')
    const completed = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(completed.status, 'completed')
    assert.equal(completed.workerId, external.worker.id)
    assert.equal(completed.errorCode, null)
    assert.equal(completed.leaseHash, null)
    assert.equal(completed.leaseExpiresAt, null)
    assert.equal(completed.outputBytes, item.plain.length)
    const outputKey = completed.outputKey
    assert.ok(outputKey)
    assert.deepEqual(await h.readOutput(outputKey), item.plain, 'submitted bytes are stored exactly')
    const first = await fetch(url, { headers: h.auth })
    assert.equal(first.status, 200)
    assert.equal(first.headers.get('content-type'), 'image/webp')
    assert.equal(first.headers.get('cache-control'), 'private, no-cache, no-transform')
    assert.match(first.headers.get('vary') ?? '', /Authorization/i)
    const etag = first.headers.get('etag')
    assert.ok(etag)
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), item.plain, 'delivery must equal the submitted bytes')
    const conditional = await fetch(url, { headers: { ...h.auth, 'If-None-Match': etag! } })
    assert.equal(conditional.status, 304)
    assert.equal(conditional.headers.get('etag'), etag)
    assert.equal(conditional.headers.get('cache-control'), 'private, no-cache, no-transform')
    assert.equal((await conditional.arrayBuffer()).byteLength, 0)
    const unauthConditional = await fetch(url, { headers: { 'If-None-Match': '*' } })
    assert.equal(unauthConditional.status, 401)
    await unauthConditional.arrayBuffer()
    assert.equal(h.reads(), readsBeforeSubmission, 'delivery and revalidation must not read the original')
    snapshots.push({ id: job.id, fileId: file.id, outputKey, outputBytes: completed.outputBytes!, updatedAt: completed.updatedAt, plain: item.plain })
  }
  assert.equal(builtinClaimed, 0, 'built-in must never claim an externally completed job')
  // Exercise scheduler/backfill and background-maintenance ticks; healthy external results stay untouched.
  const backfill = await fetch(`${h.base}/system/media/backfill`, { method: 'POST',
    headers: { ...h.auth, 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(backfill.status, 204)
  await h.runMediaQueueBatch()
  await h.cleanupOutputs()
  assert.equal(await h.builtin.claim(signal), null)
  assert.equal(await external.client.claim(signal), null)
  assert.equal(h.reads(), 0, 'scheduler and maintenance ticks must not fetch originals')
  for (const snapshot of snapshots) {
    const row = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: snapshot.id } })
    assert.equal(row.status, 'completed')
    assert.equal(row.workerId, external.worker.id)
    assert.equal(row.outputKey, snapshot.outputKey)
    assert.equal(row.outputBytes, snapshot.outputBytes)
    assert.equal(row.updatedAt.getTime(), snapshot.updatedAt.getTime())
    assert.equal(await h.prisma.mediaJob.count({ where: { fileId: snapshot.fileId } }), 1)
    assert.deepEqual(await h.readOutput(snapshot.outputKey), snapshot.plain)
  }
  const all = await h.prisma.mediaJob.findMany({ where: { userId: h.userId } })
  assert.equal(all.length, 2)
  assert.ok(all.every(row => row.workerId === external.worker.id))
})

test.skipIf(!process.env.MEDIA_TEST_DATABASE_URL)('external trust: malformed output, expired leases and unauthorized submissions are rejected; built-in failover uses a different job', async () => {
  const colorfulVideo = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=2',
    '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  const colorfulImage = await sharp({ create: { width: 96, height: 96, channels: 3, background: '#ff00ff' } }).png().toBuffer()
  const plainDark = await sharp({ create: { width: 64, height: 64, channels: 4,
    background: { r: 8, g: 8, b: 8, alpha: 1 } } }).webp({ quality: 75 }).toBuffer()
  const plainTransparent = await sharp({ create: { width: 32, height: 32, channels: 4,
    background: { r: 0, g: 0, b: 0, alpha: 0 } } }).webp({ quality: 75 }).toBuffer()
  const sources = new Map([['reject-video', colorfulVideo], ['reject-png', colorfulImage], ['builtin-video', colorfulVideo]])
  const h = await setupTrust(sources)
  const signal = AbortSignal.timeout(60_000)
  const external = await h.registerWorker('Authorized external', ['image.thumbnail', 'video.thumbnail'], 2)
  const otherWorker = await h.registerWorker('Other external', ['image.thumbnail'], 1)
  await h.builtin.heartbeat({ formats: h.MEDIA_FORMATS, signal, capacity: 4 })
  await external.client.heartbeat({ formats: ['video/mp4', 'image/png'], signal, capacity: 2 })
  await otherWorker.client.heartbeat({ formats: ['image/png'], signal, capacity: 1 })
  const rawSubmit = (jobId: string, body: Buffer, options: { token?: string; lease?: string; contentType?: string }) =>
    fetch(`${h.base}/worker/v2/media/jobs/${jobId}/result`, { method: 'PUT', headers: {
      ...(options.token !== undefined ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.lease !== undefined ? { 'X-Worker-Lease': options.lease } : {}),
      'Content-Type': options.contentType ?? 'image/webp',
    }, body: new Uint8Array(body) })
  async function queuedJob(file: any) {
    const url = `${h.base}/files/${file.id}/thumbnail?v=${h.thumbnailVersion(file)}`
    const response = await fetch(url, { headers: h.auth })
    assert.equal(response.status, 202)
    assert.deepEqual(await response.json(), { status: 'pending' })
    return { url, job: await h.prisma.mediaJob.findFirstOrThrow({ where: { fileId: file.id } }) }
  }
  const malformedFile = await h.createFile('malformed-and-trusted', 'video/mp4', 'reject-video', colorfulVideo)
  const malformedQueued = await queuedJob(malformedFile)
  const malformedJob = await external.client.claim(signal)
  assert.ok(malformedJob)
  assert.equal(malformedJob.id, malformedQueued.job.id)
  assert.equal(h.reads(), 0)
  const exifChunk = Buffer.alloc(12)
  exifChunk.write('EXIF', 0, 'latin1')
  exifChunk.writeUInt32LE(4, 4)
  exifChunk.write('abcd', 8, 'latin1')
  const withMetadata = Buffer.concat([plainDark, exifChunk])
  withMetadata.writeUInt32LE(withMetadata.length - 8, 4)
  const malformed: Array<[string, Buffer]> = [
    ['non-WebP bytes', Buffer.from('not a webp image')],
    ['truncated WebP', plainDark.subarray(0, Math.floor(plainDark.length / 2))],
    ['WebP with metadata chunk', withMetadata],
  ]
  for (const [label, body] of malformed) {
    const readsBefore = h.reads()
    const response = await rawSubmit(malformedJob.id, body, { token: external.token, lease: malformedJob.lease })
    assert.equal(response.status, 400, label)
    assert.equal((await response.json() as { code?: string }).code, 'MEDIA_INVALID_RESULT', label)
    assert.equal(h.reads(), readsBefore, label)
    const row: MediaJob = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: malformedJob.id } })
    assert.equal(row.status, 'leased', label)
    assert.equal(row.outputKey, null, label)
    assert.equal(row.outputBytes, null, label)
  }
  const wrongType = await rawSubmit(malformedJob.id, plainDark, { token: external.token, lease: malformedJob.lease, contentType: 'image/png' })
  assert.equal(wrongType.status, 415)
  assert.equal((await wrongType.json() as { code?: string }).code, 'MEDIA_UNSUPPORTED')
  assert.deepEqual(await readdir(h.dir), [], 'rejected results must not leave output files')
  const unauthorized: Array<[string, { token?: string; lease?: string }, number, string]> = [
    ['missing bearer', { lease: malformedJob.lease }, 401, 'MEDIA_AUTH_INVALID'],
    ['invalid bearer', { token: 'not-a-valid-token', lease: malformedJob.lease }, 401, 'MEDIA_AUTH_INVALID'],
    ['other worker lease', { token: otherWorker.token, lease: malformedJob.lease }, 409, 'LEASE_STALE'],
    ['wrong lease', { token: external.token, lease: 'wrong-lease' }, 409, 'LEASE_STALE'],
    ['missing lease', { token: external.token }, 409, 'LEASE_STALE'],
  ]
  for (const [label, options, status, code] of unauthorized) {
    const readsBefore = h.reads()
    const response = await rawSubmit(malformedJob.id, plainDark, options)
    assert.equal(response.status, status, label)
    assert.equal((await response.json() as { code?: string }).code, code, label)
    if (status === 401) assert.equal(response.headers.get('www-authenticate'), 'Bearer', label)
    assert.equal(h.reads(), readsBefore, label)
  }
  const afterRejects = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: malformedJob.id } })
  assert.equal(afterRejects.status, 'leased')
  assert.equal(afterRejects.outputKey, null)
  const pauseOther = await fetch(`${h.base}/system/media/workers/${otherWorker.worker.id}`, { method: 'PATCH',
    headers: { ...h.auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) })
  assert.equal(pauseOther.status, 204)
  // The lease holder can still submit a valid intentionally plain result after the rejections.
  const readsBeforeSubmit = h.reads()
  await external.client.result(malformedJob, { output: plainDark, signal })
  assert.equal(h.reads(), readsBeforeSubmit)
  const malformedDone = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: malformedJob.id } })
  assert.equal(malformedDone.status, 'completed')
  assert.equal(malformedDone.workerId, external.worker.id)
  assert.equal(malformedDone.outputBytes, plainDark.length)
  const malformedKey = malformedDone.outputKey
  assert.ok(malformedKey)
  assert.deepEqual(await h.readOutput(malformedKey), plainDark)
  const malformedResponse = await fetch(malformedQueued.url, { headers: h.auth })
  assert.equal(malformedResponse.status, 200)
  assert.deepEqual(Buffer.from(await malformedResponse.arrayBuffer()), plainDark)
  const malformedEtag = malformedResponse.headers.get('etag')
  assert.ok(malformedEtag)
  // Expired lease: submission and renewal fail, then MySQL recovery issues a fresh lease.
  const expiredFile = await h.createFile('expired-lease', 'image/png', 'reject-png', colorfulImage)
  const expiredQueued = await queuedJob(expiredFile)
  await external.client.heartbeat({ formats: ['video/mp4', 'image/png'], signal, capacity: 2 })
  const expiredJob = await external.client.claim(signal)
  assert.ok(expiredJob)
  assert.equal(expiredJob.id, expiredQueued.job.id)
  await h.prisma.mediaJob.update({ where: { id: expiredJob.id }, data: { leaseExpiresAt: new Date(Date.now() - 60_000) } })
  const readsBeforeExpired = h.reads()
  const expiredResponse = await rawSubmit(expiredJob.id, plainTransparent, { token: external.token, lease: expiredJob.lease })
  assert.equal(expiredResponse.status, 409)
  assert.equal((await expiredResponse.json() as { code?: string }).code, 'LEASE_STALE')
  assert.equal(h.reads(), readsBeforeExpired)
  await assert.rejects(external.client.renew(expiredJob, signal), { code: 'LEASE_LOST' })
  const expiredRow = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: expiredJob.id } })
  assert.equal(expiredRow.status, 'leased')
  assert.equal(expiredRow.outputKey, null)
  assert.equal(expiredRow.outputBytes, null)
  const reclaimed = await external.client.claim(signal)
  assert.ok(reclaimed)
  assert.equal(reclaimed.id, expiredJob.id)
  assert.notEqual(reclaimed.lease, expiredJob.lease)
  const readsBeforeReclaim = h.reads()
  await external.client.result(reclaimed, { output: plainTransparent, signal })
  assert.equal(h.reads(), readsBeforeReclaim)
  const expiredDone = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: expiredJob.id } })
  assert.equal(expiredDone.status, 'completed')
  assert.equal(expiredDone.workerId, external.worker.id)
  assert.equal(expiredDone.outputBytes, plainTransparent.length)
  const expiredKey = expiredDone.outputKey
  assert.ok(expiredKey)
  assert.deepEqual(await h.readOutput(expiredKey), plainTransparent)
  // External unavailability: strict external-only waits, then a different job runs on the built-in.
  const pauseExternal = await fetch(`${h.base}/system/media/workers/${external.worker.id}`, { method: 'PATCH',
    headers: { ...h.auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }) })
  assert.equal(pauseExternal.status, 204)
  await assert.rejects(external.client.claim(signal))
  const failoverFile = await h.createFile('builtin-failover', 'video/mp4', 'builtin-video', colorfulVideo)
  const externalOnly = await fetch(`${h.base}/system/media/policy`, { method: 'PATCH',
    headers: { ...h.auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoRouting: 'external-only' }) })
  assert.equal(externalOnly.status, 204)
  const failoverQueued = await queuedJob(failoverFile)
  await h.builtin.heartbeat({ formats: h.MEDIA_FORMATS, signal, capacity: 4 })
  const readsBeforeExternalOnly = h.reads()
  assert.equal(await h.builtin.claim(signal), null, 'external-only must wait when no external worker is online')
  assert.equal(h.reads(), readsBeforeExternalOnly)
  const stillQueued = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: failoverQueued.job.id } })
  assert.equal(stillQueued.status, 'queued')
  assert.equal(stillQueued.workerId, null)
  const preferExternal = await fetch(`${h.base}/system/media/policy`, { method: 'PATCH',
    headers: { ...h.auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ videoRouting: 'prefer-external' }) })
  assert.equal(preferExternal.status, 204)
  await h.builtin.heartbeat({ formats: h.MEDIA_FORMATS, signal, capacity: 4 })
  const failoverJob = await h.builtin.claim(signal)
  assert.ok(failoverJob, 'built-in claims the different unclaimed job after external unavailability')
  assert.equal(failoverJob.id, failoverQueued.job.id)
  assert.notEqual(failoverJob.id, malformedJob.id)
  assert.notEqual(failoverJob.id, expiredJob.id)
  const readsBeforeBuiltin = h.reads()
  await h.processMediaJob(h.builtin, { job: failoverJob, shutdown: signal })
  const readsAfterBuiltin = h.reads()
  assert.ok(readsAfterBuiltin > readsBeforeBuiltin, 'built-in rendered the job from its source')
  const failoverDone = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: failoverJob.id } })
  assert.equal(failoverDone.status, 'completed', `built-in failover: ${failoverDone.errorCode}`)
  assert.equal(failoverDone.workerId, 'builtin')
  assert.equal(failoverDone.errorCode, null)
  assert.ok(failoverDone.outputBytes && failoverDone.outputBytes > 0)
  const failoverKey = failoverDone.outputKey
  assert.ok(failoverKey)
  const builtinOutput = await h.readOutput(failoverKey)
  assert.ok(builtinOutput)
  const builtinMeta = await sharp(builtinOutput).metadata()
  assert.equal(builtinMeta.format, 'webp')
  assert.ok(builtinMeta.width && builtinMeta.width <= 384 && builtinMeta.height && builtinMeta.height <= 384)
  const failoverResponse = await fetch(failoverQueued.url, { headers: h.auth })
  assert.equal(failoverResponse.status, 200)
  assert.deepEqual(Buffer.from(await failoverResponse.arrayBuffer()), builtinOutput)
  // The completed external jobs were never repeated or modified by the failover work.
  const malformedAfter = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: malformedJob.id } })
  assert.equal(malformedAfter.status, 'completed')
  assert.equal(malformedAfter.workerId, external.worker.id)
  assert.equal(malformedAfter.outputKey, malformedKey)
  assert.equal(malformedAfter.outputBytes, plainDark.length)
  assert.equal(await h.prisma.mediaJob.count({ where: { fileId: malformedFile.id } }), 1)
  const expiredAfter = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: expiredJob.id } })
  assert.equal(expiredAfter.status, 'completed')
  assert.equal(expiredAfter.workerId, external.worker.id)
  assert.equal(expiredAfter.outputKey, expiredKey)
  assert.equal(expiredAfter.outputBytes, plainTransparent.length)
  assert.equal(await h.prisma.mediaJob.count({ where: { fileId: expiredFile.id } }), 1)
  assert.deepEqual(await h.readOutput(malformedKey), plainDark)
  assert.deepEqual(await h.readOutput(expiredKey), plainTransparent)
  const revalidated = await fetch(malformedQueued.url, { headers: { ...h.auth, 'If-None-Match': malformedEtag! } })
  assert.equal(revalidated.status, 304)
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0)
  const exactAgain = await fetch(malformedQueued.url, { headers: h.auth })
  assert.equal(exactAgain.status, 200)
  assert.deepEqual(Buffer.from(await exactAgain.arrayBuffer()), plainDark)
  await h.cleanupOutputs()
  assert.equal(await h.builtin.claim(signal), null)
  assert.equal(h.reads(), readsAfterBuiltin, 'completed results must not trigger follow-up provider reads')
  assert.equal(await h.prisma.mediaJob.count({ where: { userId: h.userId } }), 3)
})

afterEach(() => { mock.restore() })
