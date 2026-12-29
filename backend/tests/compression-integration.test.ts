import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash, randomBytes } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { S3Client } from '@aws-sdk/client-s3'
import sharp from 'sharp'
import { outputName, savesEnough } from '../src/modules/compression/policy.js'

test('5% savings uses exact bytes even for large objects; names preserve basename', () => {
  for (const scale of [1n, 10n ** 15n]) {
    assert.ok(savesEnough(100n * scale, 95n * scale))
    assert.ok(!savesEnough(100n * scale, 95n * scale + 1n))
    assert.ok(!savesEnough(100n * scale, 100n * scale))
  }
  assert.ok(!savesEnough(11n, 0n))
  assert.equal(outputName('a.b.JPEG', { mime: 'image/webp', collisionIndex: 1 }), 'a.b (1).webp')
  assert.equal(Array.from(outputName('🎥'.repeat(255), { mime: 'video/mp4' })).length, 255)
})

const url = process.env.COMPRESSION_TEST_DATABASE_URL
test.skipIf(!url)('compression HTTP: isolated credentials, review snapshot, private preview, fenced publication and cleanup', async () => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  const builtin = randomBytes(32).toString('hex')
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), MEDIA_WORKER_TOKEN: randomBytes(32).toString('hex'),
    COMPRESSION_WORKER_TOKEN: builtin, AI_ENABLED: 'false' })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { maintainCompression } = await import('../src/modules/compression/maintenance.js')
  const { drainValidations } = await import('../src/modules/compression/validation-queue.js')
  const validatePending = () => drainValidations({ signal: AbortSignal.timeout(60_000) })
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID()
  const otherId = randomUUID()
  onTestFinished(async () => {
    server.close()
    await prisma.mediaRuntime.deleteMany({ where: { id: 'compression' } })
    await prisma.compressionObject.deleteMany({ where: { userId } })
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } })
    await prisma.$disconnect()
  })
  assert.equal(await prisma.user.count(), 0)
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  const user = await prisma.user.create({ data: { id: userId, name: 'Fixture', role: 'user', email: 'compression@example.invalid', passwordHash: 'unused' } })
  const session = await prisma.userSession.create({ data: { userId, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 180_000) } })
  const owner = signAccessToken({ sub: userId, sid: session.id })
  await prisma.user.create({ data: { id: otherId, name: 'Other', role: 'user', email: 'compression-other@example.invalid', passwordHash: 'unused' } })
  const otherSession = await prisma.userSession.create({ data: { userId: otherId, refreshTokenHash: 'other', expiresAt: new Date(Date.now() + 180_000) } })
  const otherOwner = signAccessToken({ sub: otherId, sid: otherSession.id })
  const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: 'fixture', email: user.email, scopes: [] } })
  const connectedAccountId = account.id
  await prisma.storageAccount.create({ data: { connectedAccountId } })
  await prisma.s3StorageConfig.create({ data: { userId, connectedAccountId, name: 'Fixture', bucket: 'fixture', region: 'us-east-1', endpoint: 'http://127.0.0.1:1',
    accessKeyIdEncrypted: encryptText('unused'), secretAccessKeyEncrypted: encryptText('unused') } })
  const png = await sharp({ create: { width: 480, height: 320, channels: 3, background: 'red' } }).png({ compressionLevel: 0 }).toBuffer()
  const chunks = [png.subarray(0, 8)]
  for (let i = 8; i < png.length;) {
    const end = i + png.readUInt32BE(i) + 12
    if (png.toString('ascii',i+4,i+8) !== 'pHYs') chunks.push(png.subarray(i, end))
    i = end
  }
  const original = Buffer.concat(chunks)
  const output = await sharp(original).webp({ lossless: true }).toBuffer()
  const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
  const objects = new Map<string, Buffer>()
  const parts = new Map<string, Buffer>()
  let truncateSource = false
  type StorageCommand = {
    input: { Key?: string; Range?: string; Body?: Buffer; IfMatch?: string; IfNoneMatch?: string }
  }
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: StorageCommand) => {
    const input = command.input
    const meta = { $metadata: { httpStatusCode: 200 } }
    if (command.constructor.name === 'ListObjectsV2Command') {
      return { ...meta, Contents: Array.from(objects, ([Key, bytes]) => ({ Key, Size: bytes.length })) }
    }
    const key = input.Key
    assert.ok(key)
    const body = objects.get(key)
    const etag = body ? `"fixture-${hash(body)}"` : null
    switch (command.constructor.name) {
      case 'HeadObjectCommand':
        if (!body) throw Object.assign(new Error('Not found'), { $metadata: { httpStatusCode: 404 } })
        return { ...meta, ETag: etag, ContentType: key.endsWith('webm') ? 'video/webm' : key.endsWith('webp') ? 'image/webp' : key.endsWith('mp4') ? 'video/mp4' : 'image/png', ContentLength: body.length }
      case 'GetObjectCommand': {
        assert.equal(input.IfMatch, etag)
        assert.ok(body)
        assert.ok(input.Range)
        const [a,b] = input.Range.slice(6).split('-').map(Number)
        const bytes = body.subarray(a,b+1)
        const streamed = truncateSource && key === 'src' ? bytes.subarray(0, -1) : bytes
        return { $metadata: { httpStatusCode: 206 }, Body: Readable.from([streamed]), ContentLength: bytes.length,
          ContentRange: `bytes ${a}-${b}/${body.length}` }
      }
      case 'CreateMultipartUploadCommand': return { ...meta, UploadId: randomUUID() }
      case 'UploadPartCommand':
        assert.ok(Buffer.isBuffer(input.Body))
        parts.set(key, input.Body)
        return { ...meta, ETag: 'part' }
      case 'CompleteMultipartUploadCommand':
        assert.equal(input.IfNoneMatch, '*')
        assert.ok(!objects.has(key))
        objects.set(key, parts.get(key)!); return meta
      case 'DeleteObjectCommand':
        assert.equal(input.IfMatch, etag)
        objects.delete(key); return { $metadata: { httpStatusCode: 204 } }
      case 'AbortMultipartUploadCommand': return meta
      default: throw new Error(command.constructor.name)
    }
  })
  const saved = { userId, connectedAccountId, name: 'sample.png', provider: 's3', mimeType: 'image/png', sizeBytes: BigInt(original.length) }
  const pendingSha256 = '0'.repeat(64)
  const file = await prisma.file.create({ data: { ...saved, starred: true, providerFileId: 'src', pendingSha256 } })
  objects.set('src', original)
  await prisma.file.create({ data: { ...saved, name: 'sample.webp', providerFileId: 'other' } })
  const call = async (path: string, token: string, body?: unknown, lease?: string, method = body ? 'POST' : 'GET') => {
    const resp = await fetch(base + path, { method, headers: { Authorization: `Bearer ${token}`,
      ...(lease ? { 'X-Worker-Lease': lease } : {}), ...(Buffer.isBuffer(body) ? {
        'Content-Type': 'application/octet-stream', 'Content-Range': `bytes 0-${body.length-1}/${body.length}`,
      } : { 'Content-Type': 'application/json' }) }, body: Buffer.isBuffer(body) ? new Uint8Array(body) : JSON.stringify(body) })
    return resp
  }
  const json = async (request: Promise<Response>) => {
    const res = await request
    const text = await res.text()
    assert.ok(res.ok, `${res.url.split('?')[0]}: ${res.status} ${text.substring(0, 150)}`)
    return JSON.parse(text)
  }
  const admin = '/compression'
  const worker = '/worker/v2/compression'
  const tasks = ['image.compress']
  const { token } = await json(call(admin + '/workers', owner, { name: 'Fixture', tasks, trusted: true }))
  assert.ok(token)
  const { token: otherToken } = await json(call(admin + '/workers', otherOwner, { name: 'Other worker', tasks, trusted: true }))
  const otherWorker = await prisma.registeredWorker.findFirstOrThrow({ where: { userId: otherId } })
  assert.equal((await call(`${admin}/workers/${otherWorker.id}/pause`, owner, {})).status, 404)
  assert.equal((await call(admin + '/routing', owner, { routing: {
    'image.compress': { mode: 'specific', workerId: otherWorker.id }, 'video.compress': { mode: 'automatic' },
  } }, undefined, 'PATCH')).status, 400)
  await json(call(worker + '/heartbeat', otherToken, { protocolVersion: 2, capabilities: { tasks, concurrency: 1 } }))
  assert.equal((await call('/worker/v2/media/claim', token, {})).status, 401)
  await json(call('/worker/v2/compression/heartbeat', token, { protocolVersion: 2, capabilities: { tasks, concurrency: 2 } }))
  const queue = (id: string, expectedMode = 'review') => json(call(admin + '/jobs', owner, { fileIds: [id], folderIds: [], expectedMode }))
  assert.equal((await queue(file.id)).queued, 1)
  assert.equal((await json(call(worker + '/claim', otherToken, {}))).job, null)
  assert.equal((await queue(file.id)).queued, 0)
  await json(call(worker + '/heartbeat', builtin, { protocolVersion: 2, capabilities: { tasks, concurrency: 1 } }))
  const setRoute = (mode: string) => json(call(admin + '/routing', owner, { routing: {
    'image.compress': { mode }, 'video.compress': { mode: 'automatic' },
  } }, undefined, 'PATCH'))
  await setRoute('builtin-only')
  assert.equal((await json(call(worker + '/claim', token, {}))).job, null)
  const localJob = (await json(call(worker + '/claim', builtin, {}))).job
  assert.ok(localJob?.leaseToken)
  await json(call(`${worker}/jobs/${localJob.id}/fail`, builtin, {}, localJob.leaseToken))
  const localRuntime = await prisma.mediaRuntime.findUniqueOrThrow({ where: { id: 'compression' } })
  assert.ok(localRuntime.cooldownUntil && localRuntime.cooldownUntil.getTime() > Date.now())
  await prisma.compressionJob.update({ where: { id: localJob.id }, data: { availableAt: new Date(0) } })
  assert.equal((await json(call(worker + '/claim', builtin, {}))).job, null, 'built-in cooldown blocks claim')
  await setRoute('prefer-builtin')
  const externalJob = (await json(call(worker + '/claim', token, {}))).job
  assert.ok(externalJob?.leaseToken, 'external can claim while preferred built-in cools down')
  await json(call(`${worker}/jobs/${externalJob.id}/fail`, token, {}, externalJob.leaseToken))
  const externalWorker = await prisma.registeredWorker.findFirstOrThrow({ where: { userId } })
  assert.ok(externalWorker.compressionCooldownUntil && externalWorker.compressionCooldownUntil.getTime() > Date.now())
  await prisma.mediaRuntime.update({ where: { id: 'compression' }, data: { cooldownUntil: null } })
  await prisma.registeredWorker.update({ where: { id: externalWorker.id }, data: { compressionCooldownUntil: null } })
  await prisma.compressionJob.update({ where: { id: localJob.id }, data: { availableAt: new Date(0), attempt: 0 } })
  await setRoute('external-only')
  assert.equal((await json(call(worker + '/claim', builtin, {}))).job, null)
  await setRoute('prefer-external')
  assert.equal((await json(call(worker + '/claim', builtin, {}))).job, null, 'external preferred')
  await json(call(admin + '/policy', owner, { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'replace' }, undefined, 'PATCH'))
  const upload = async () => {
    const { job } = await json(call(worker + '/claim', token, {}))
    assert.ok(job?.leaseToken)
    const jobPath = worker + '/jobs/' + job.id
    const send = (suffix: string, body?: unknown, method?: string) => call(jobPath + suffix, token, body, job.leaseToken, method)
    assert.ok(!(await call(jobPath + '/input', token, undefined, randomUUID())).ok)
    await json(send('/renew', { progressPercent: 20, etaSeconds: 600 }))
    const progress = (await json(call(admin + '?status=leased', owner))).jobs.find((row: { id: string }) => row.id === job.id)
    assert.equal(progress.progressPercent, 20)
    assert.ok(progress.etaSeconds > 0 && progress.etaSeconds <= 600)
    assert.ok(progress.startedAt && !progress.processingFinishedAt)
    assert.deepEqual(Buffer.from(await (await send('/input')).arrayBuffer()), original)
    const declaration = { sizeBytes: String(output.length), mimeType: 'image/webp', sha256: hash(output) }
    assert.equal((await json(send('/output', declaration))).offset, '0')
    assert.equal((await json(send('/output', output, 'PUT'))).offset, String(output.length))
    assert.equal((await json(send('/output', declaration))).offset, String(output.length))
    await Promise.all([json(send('/complete', {})), json(send('/complete', {}))])
    const pending = await prisma.compressionJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(pending.status, 'review')
    assert.ok(pending.processingFinishedAt && pending.startedAt && pending.processingFinishedAt >= pending.startedAt)
    assert.equal(pending.completedAt, null)
    assert.equal((await send('/renew', {})).status, 409)
    assert.equal((await call(jobPath + '/complete', token, {}, randomUUID())).status, 409)
    assert.equal((await send('/complete', { normalized: true })).status, 409)
    await json(send('/complete', {}))
    return job.id as string
  }
  const id = await upload()
  await validatePending()
  const path = `${admin}/jobs/${id}`
  await maintainCompression()
  assert.ok(objects.has('src'))
  const { token: preview } = await json(call(path + '/preview', owner, {}))
  const bytes = await fetch(`${base}${path}/output?token=${preview}`, { headers: { Range: 'bytes=0-7' } })
  assert.equal(bytes.status, 206)
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), output.subarray(0,8))
  objects.set('src', Buffer.alloc(original.length))
  assert.equal((await call(path + '/replace', owner, {})).status, 409)
  objects.set('src', original)
  truncateSource = true
  assert.equal((await call(path + '/replace', owner, {})).status, 409)
  truncateSource = false
  const results = await Promise.all([call(path + '/replace',owner,{}),call(path + '/replace',owner,{})])
  assert.equal(results.filter(r => r.ok).length, 1)
  const updated = await prisma.file.findUniqueOrThrow({ where: { id: file.id } })
  assert.equal(updated.name, 'sample (1).webp')
  assert.equal(updated.starred, true)
  assert.equal(updated.sizeBytes, BigInt(output.length))
  assert.equal(updated.originalSha256, hash(original))
  assert.equal(updated.originalSizeBytes, BigInt(original.length))
  assert.equal(updated.contentSha256, hash(output))
  assert.equal(updated.pendingSha256, null)
  assert.ok(objects.has('src'), 'publication commits before deletion')
  await maintainCompression()
  await prisma.compressionObject.updateMany({ where: { jobId: id }, data: { nextCheck: new Date(0) } })
  await maintainCompression()
  assert.ok(!objects.has('src'))
  assert.deepEqual(objects.get(updated.providerFileId), output)
  assert.equal((await queue(file.id, 'replace')).queued, 0)
  assert.ok(!(await fetch(`${base}${path}/output?token=${preview}`)).ok)
  const firstSource = Buffer.concat([original, original])
  const next = await prisma.file.create({ data: { ...saved, providerFileId: 'second', originalSha256: hash(firstSource),
    originalSizeBytes: BigInt(firstSource.length), contentSha256: hash(original) } })
  objects.set('second', original)
  assert.equal((await queue(next.id, 'replace')).queued, 1)
  const auto = await upload()
  await validatePending()
  await maintainCompression()
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: auto } })).status, 'completed')
  assert.equal((await call(`${admin}/jobs/${auto}/replace`, owner, {})).status, 409)
  const recompressed = await prisma.file.findUniqueOrThrow({ where: { id: next.id } })
  assert.equal(recompressed.originalSha256, hash(firstSource))
  assert.equal(recompressed.originalSizeBytes, BigInt(firstSource.length))
  assert.equal(recompressed.contentSha256, hash(output))

  // No available video worker does not consume an attempt. Start the exact
  // shipped engine under a separate, video-only external registration.
  const { CompressionWorkerClient } = await import('../src/modules/compressor/client.js')
  const { processCompressionJob } = await import('../src/modules/compressor/runner.js')
  const temp = await mkdtemp(join(tmpdir(), 'compression-test-'))
  onTestFinished(() => rm(temp, { recursive: true, force: true }))
  const videoPath = join(temp, 'fixture.mp4')
  execFileSync('ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=s=640x360:r=24:d=3','-c:v','libx264',
    '-crf','10','-threads','2','-movflags','+faststart',videoPath])
  const video = await readFile(videoPath)
  objects.set('movie.mp4', video)
  const movie = await prisma.file.create({ data: { ...saved, name: 'movie.mp4', mimeType: 'video/mp4',
    providerFileId: 'movie.mp4', sizeBytes: BigInt(video.length) } })
  await json(call(admin + '/policy', owner, { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' }, undefined, 'PATCH'))
  assert.equal((await queue(movie.id)).queued, 1)
  const waiting = (await json(call(admin + '?status=waiting', owner))).jobs[0]
  assert.equal(waiting.status, 'waiting')
  assert.equal((await json(call(worker + '/claim', token, {}))).job, null)
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: waiting.id } })).attempt, 0)
  const videoAuth = await json(call(admin + '/workers', owner, { name: 'External video', tasks: ['video.compress'], trusted: true }))
  const client = new CompressionWorkerClient(base + worker, videoAuth.token)
  const signal = AbortSignal.timeout(60_000)
  await client.heartbeat(['video.compress'], signal)
  const videoJob = await client.claim(signal)
  assert.ok(videoJob && videoJob.id === waiting.id)
  await processCompressionJob(client, { job: videoJob, signal, options: { workRoot: temp, tasks: ['video.compress'] } })
  await validatePending()
  const ready = await prisma.compressionJob.findUniqueOrThrow({ where: { id: waiting.id } })
  assert.equal(ready.status, 'review', ready.errorCode ?? '')
  assert.equal(ready.outputMime, 'video/webm')
  assert.ok(ready.outputBytes && savesEnough(ready.originalBytes, ready.outputBytes))
  assert.ok(ready.expiresAt && Math.abs(ready.expiresAt.getTime() - Date.now() - 7*86400_000) < 10_000)
  const clips = await prisma.compressionObject.findMany({ where: { jobId: ready.id, state: 'clip' } })
  assert.equal(clips.length, 2)
  const moviePath = `${admin}/jobs/${ready.id}`
  const { token: clipToken } = await json(call(moviePath + '/preview', owner, {}))
  for (const side of ['original', 'output']) {
    const response = await fetch(`${base}${moviePath}/${side}?token=${clipToken}`, { headers: { Range: 'bytes=0-15' } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('Content-Type'), 'video/mp4')
    const prefix = Buffer.from(await response.arrayBuffer())
    assert.ok(clips.some(clip => objects.get(clip.objectId)?.subarray(0,16).equals(prefix)))
  }
  await prisma.compressionJob.update({ where: { id: ready.id }, data: { expiresAt: new Date(0) } })
  assert.equal((await call(`${admin}/jobs/${ready.id}/replace`, owner, {})).status, 409)
  await maintainCompression()
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: ready.id } })).status, 'expired')
  assert.deepEqual(objects.get('movie.mp4'), video)
  assert.ok(!objects.has(ready.objectId!))
  for (const clip of clips) assert.ok(!objects.has(clip.objectId))

  const { retryBeforeUpgrade } = await import('../src/modules/compression/recovery-retry.js')
  const damagedPath = join(temp, 'recover.mp4')
  execFileSync('ffmpeg', ['-v','error','-i',videoPath,'-c','copy',damagedPath])
  const damaged = await readFile(damagedPath)
  const moov = damaged.lastIndexOf('moov') - 4
  assert.equal(moov + damaged.readUInt32BE(moov), damaged.length)
  damaged.writeUInt32BE(2_370_000_000, moov)
  objects.set('recover.mp4', Buffer.from(damaged))
  const recover = await prisma.file.create({ data: { ...saved, name: 'recover.mp4', mimeType: 'video/mp4',
    providerFileId: 'recover.mp4', sizeBytes: BigInt(damaged.length) } })
  assert.equal((await queue(recover.id)).queued, 1)
  const legacy = await client.claim(signal)
  assert.ok(legacy)
  await client.skip({ job: legacy, reason: 'unsupported', detail: 'NORMALIZATION_FAILED', signal })
  const cutoff = new Date(Date.now() + 1_000)
  assert.equal(await retryBeforeUpgrade(ready.id, cutoff), false)
  assert.equal(await retryBeforeUpgrade(legacy.id, new Date(0)), false)
  assert.equal(await retryBeforeUpgrade(legacy.id, cutoff), true)
  assert.equal(await retryBeforeUpgrade(legacy.id, cutoff), false)
  const retry = await client.claim(signal)
  assert.ok(retry && retry.id === legacy.id)
  const stages: string[] = []
  const renew = client.renew.bind(client)
  client.renew = async (item, abort) => {
    await renew(item, abort)
    if (item.stage) stages.push(item.stage.name)
  }
  await processCompressionJob(client, { job: retry, signal, options: { workRoot: temp, tasks: ['video.compress'] } })
  await validatePending()
  const recovered = await prisma.compressionJob.findUniqueOrThrow({ where: { id: retry.id } })
  assert.equal(recovered.status, 'review', recovered.errorCode ?? '')
  assert.ok(stages.includes('remuxing'))
  assert.deepEqual(objects.get('recover.mp4'), damaged)
  assert.equal((await call(`${admin}/jobs/${retry.id}/discard`, owner, {})).status, 204)

  // Both encoder slots hand off directly into review.
  await json(call(worker + '/heartbeat', token, { protocolVersion: 2, capabilities: { tasks, concurrency: 2 } }))
  for (const key of ['parallel-a', 'parallel-b']) {
    const source = await prisma.file.create({ data: { ...saved, providerFileId: key } })
    objects.set(key, original)
    assert.equal((await queue(source.id)).queued, 1)
  }
  const submitted = await Promise.all([upload(), upload()])
  assert.notEqual(submitted[0], submitted[1])
  await Promise.all([validatePending(), validatePending()])
  for (const jobId of submitted) {
    const checked = await prisma.compressionJob.findUniqueOrThrow({ where: { id: jobId } })
    assert.equal(checked.status, 'review')
    assert.equal(checked.attempt, 1)
    assert.equal(checked.validationAttempts, 0)
    assert.equal((await call(`${admin}/jobs/${jobId}/discard`, owner, {})).status, 204)
  }

  const { workers } = await json(call(admin, owner))
  const external = workers.find((w: { name: string }) => w.name === 'Fixture')
  const last = await prisma.file.create({ data: { ...saved, providerFileId: 'last' } })
  objects.set('last', original)
  assert.equal((await queue(last.id)).queued, 1)
  const lost = (await json(call(worker + '/claim', token, {}))).job
  assert.equal((await call(`${admin}/workers/${external.id}/pause`,owner,{})).status, 204)
  assert.equal((await call(`${worker}/jobs/${lost.id}/input`, token, undefined, lost.leaseToken)).status, 401)
  await json(call(worker + '/heartbeat', builtin, { protocolVersion: 2, capabilities: { tasks, concurrency: 1 } }))
  const claims = await Promise.all([0,1].map(() => json(call(worker + '/claim', builtin, {}))))
  const claimed = claims.map(r => r.job).filter(Boolean)
  assert.equal(claimed.length, 1)
  assert.equal(claimed[0].id, lost.id)
  const lease = claimed[0].leaseToken
  const blocked = await call(`${worker}/jobs/${lost.id}/output`, builtin,
    { sizeBytes: String(original.length), mimeType: 'image/webp', sha256: hash(original) }, lease)
  assert.equal(blocked.status, 409)
  const skipped = await prisma.compressionJob.findUniqueOrThrow({ where: { id: lost.id } })
  assert.equal(skipped.status, 'skipped')
  assert.equal(skipped.errorCode, 'INSUFFICIENT_SAVINGS')
  assert.equal(await prisma.compressionObject.count({ where: { jobId: lost.id } }), 0)
  assert.deepEqual(objects.get('last'), original)
})

afterEach(() => { mock.restore() })
