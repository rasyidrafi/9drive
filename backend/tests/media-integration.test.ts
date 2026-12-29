import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { directArtifactFixture, readDirectArtifact } from './direct-artifact-fixture.js'

async function setupTrust() {
  const db = new URL(process.env.MEDIA_TEST_DATABASE_URL!)
  assert.equal(db.pathname, '/media_verify')
  assert.equal(db.hostname, '127.0.0.1')
  const dir = await mkdtemp(join(tmpdir(), 'media-trust-'))
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), AI_ENABLED: 'false', WORKER_MODE: 'external-only' })
  const [{ prisma }, { app }, { signAccessToken }, { MediaWorkerClient }, { thumbnailVersion },
    { runMediaQueueBatch }, { processMediaJob }] = await Promise.all([
    import('../src/config/prisma.js'), import('../src/app.js'), import('../src/utils/jwt.js'),
    import('../src/modules/media-renderer/client.js'), import('../src/modules/media/version.js'),
    import('../src/modules/media/queue.js'), import('../src/scripts/media-worker.js'),
  ])
  const store = await directArtifactFixture()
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
    await prisma.user.deleteMany({ where: { id: userId } })
    await prisma.$disconnect()
    await store.close()
    await rm(dir, { recursive: true, force: true })
  })
  const user = await prisma.user.create({ data: {
    id: userId, name: 'External trust test', role: 'admin', email: `${userId}@example.invalid`, passwordHash: 'unused',
  } })
  const session = await prisma.userSession.create({ data: {
    userId, refreshTokenHash: 'unused', expiresAt: new Date(Date.now() + 120_000),
  } })
  const auth = { Authorization: `Bearer ${signAccessToken({ sub: user.id, sid: session.id })}` }
  const createFile = await store.seed(userId)
  async function registerWorker(name: string, tasks: string[], maxConcurrency = 1) {
    const response = await fetch(`${base}/system/media/workers`, { method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ trusted: true, name, tasks, maxConcurrency }) })
    assert.equal(response.status, 201)
    const created = await response.json() as { token: string; worker: { id: string } }
    return { worker: created.worker, token: created.token, client: new MediaWorkerClient(workerUrl, created.token) }
  }
  return { base, workerUrl, dir, prisma, auth, userId, createFile, registerWorker, store,
    thumbnailVersion, runMediaQueueBatch, processMediaJob }
}

test.skipIf(!process.env.MEDIA_TEST_DATABASE_URL)('registered worker renders and publishes direct S3 thumbnails once', async () => {
  const video = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x240:r=10:d=2',
    '-c:v', 'libx264', '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'])
  const image = await sharp({ create: { width: 160, height: 120, channels: 3, background: 'red' } }).png().toBuffer()
  const h = await setupTrust()
  const signal = AbortSignal.timeout(120_000)
  const external = await h.registerWorker('Trusted external', ['image.thumbnail', 'video.thumbnail'], 2)
  await external.client.heartbeat({ formats: ['video/mp4', 'image/png'], signal, capacity: 2 })
  const snapshots: Array<{ id: string; fileId: string; outputKey: string; updatedAt: Date }> = []
  for (const item of [{ mimeType: 'video/mp4', bytes: video, task: 'video.thumbnail' },
    { mimeType: 'image/png', bytes: image, task: 'image.thumbnail' }]) {
    const sourceReads = h.store.operations.filter(op => op.method === 'GET').length
    const file = await h.createFile('fixture', item.bytes, item.mimeType)
    const url = `${h.base}/files/${file.id}/thumbnail?v=${h.thumbnailVersion(file)}`
    const unauth = await fetch(url, { redirect: 'manual' })
    assert.equal(unauth.status, 401)
    assert.equal(unauth.headers.get('cache-control'), 'private, no-store')
    const pending = await fetch(url, { headers: h.auth, redirect: 'manual' })
    assert.equal(pending.status, 202)
    assert.deepEqual(await pending.json(), { status: 'pending' })
    assert.equal(h.store.operations.filter(op => op.method === 'GET').length, sourceReads)
    const queued = await h.prisma.mediaJob.findFirstOrThrow({ where: { fileId: file.id } })
    assert.equal(queued.status, 'queued')
    const job = await external.client.claim(signal)
    assert.ok(job)
    assert.equal(job.id, queued.id)
    assert.equal(job.task, item.task)
    assert.equal(await external.client.claim(signal), null)
    const input = await fetch(`${h.workerUrl}/jobs/${job.id}/input`, { headers: {
      Authorization: `Bearer ${external.token}`, 'X-Worker-Lease': job.lease, Range: 'bytes=0-0',
    } })
    assert.equal(input.status, 200)
    const ticket = await input.json() as { url: string; etag: string }
    const signedHeaders = new URL(ticket.url).searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
    assert.ok(signedHeaders.includes('range') && signedHeaders.includes('if-match'), 'source ticket must pin the S3 object generation')
    assert.ok(ticket.etag)
    const original = h.store.objects.get(file.providerFileId)
    assert.ok(original)
    h.store.objects.set(file.providerFileId, { ...original, body: Buffer.from('replacement') })
    const stale = await fetch(ticket.url, { headers: { Range: 'bytes=0-0', 'If-Match': ticket.etag } })
    assert.equal(stale.status, 412, 'an object replaced after signing must not be read')
    h.store.objects.set(file.providerFileId, original)
    await h.processMediaJob(external.client, { job, shutdown: signal })
    const completed = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
    assert.equal(completed.status, 'completed', `failure=${completed.errorCode}, operations=${JSON.stringify(h.store.operations.map(({ method, range }) => ({ method, range })))}`)
    assert.equal(completed.workerId, external.worker.id)
    assert.equal(completed.leaseHash, null)
    assert.equal(completed.leaseExpiresAt, null)
    assert.ok(completed.outputKey)
    assert.ok(completed.outputBytes && completed.outputBytes > 0)
    const first = await fetch(url, { headers: h.auth, redirect: 'manual' })
    assert.equal(first.status, 302)
    assert.match(first.headers.get('cache-control') ?? '', /no-store/)
    const location = first.headers.get('location')
    assert.ok(location)
    const output = await readDirectArtifact(location)
    assert.equal(output.length, completed.outputBytes)
    assert.equal((await sharp(output).metadata()).format, 'webp')
    assert.deepEqual(h.store.objects.get(completed.outputKey)?.body, output)
    await assert.rejects(external.client.renew(job, signal))
    const renamed = await h.prisma.file.update({ where: { id: file.id }, data: { name: 'renamed' } })
    assert.equal(h.thumbnailVersion(renamed), h.thumbnailVersion(file))
    await h.prisma.file.update({ where: { id: file.id }, data: { status: 'deleted', deletedAt: new Date() } })
    assert.equal((await fetch(url, { headers: h.auth, redirect: 'manual' })).status, 404)
    await h.prisma.file.update({ where: { id: file.id }, data: { status: 'active', deletedAt: null } })
    assert.equal((await fetch(url, { headers: h.auth, redirect: 'manual' })).status, 302)
    assert.equal((await fetch(url, { headers: { 'If-None-Match': '*' }, redirect: 'manual' })).status, 401)
    snapshots.push({ id: job.id, fileId: file.id, outputKey: completed.outputKey, updatedAt: completed.updatedAt })
  }
  const backfill = await fetch(`${h.base}/system/media/backfill`, { method: 'POST',
    headers: { ...h.auth, 'Content-Type': 'application/json' }, body: '{}' })
  assert.equal(backfill.status, 204)
  const before = h.store.operations.length
  await h.runMediaQueueBatch()
  assert.deepEqual(await readdir(h.dir), [])
  assert.equal(await external.client.claim(signal), null)
  assert.equal(h.store.operations.slice(before).filter(op => op.method === 'GET' || op.method === 'PUT').length, 0)
  for (const snapshot of snapshots) {
    const row = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: snapshot.id } })
    assert.equal(row.status, 'completed')
    assert.equal(row.outputKey, snapshot.outputKey)
    assert.equal(row.updatedAt.getTime(), snapshot.updatedAt.getTime())
    assert.equal(await h.prisma.mediaJob.count({ where: { fileId: snapshot.fileId } }), 1)
  }
})

test.skipIf(!process.env.MEDIA_TEST_DATABASE_URL)('wrong worker, invalid metadata and expired leases cannot publish', async () => {
  const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toBuffer()
  const h = await setupTrust()
  const worker = await h.registerWorker('Thumbnail worker', ['image.thumbnail'])
  const other = await h.registerWorker('Other worker', ['image.thumbnail'])
  const signal = AbortSignal.timeout(30_000)
  await worker.client.heartbeat({ formats: ['image/png'], signal })
  const file = await h.createFile('fixture.png', image, 'image/png')
  const url = `${h.base}/files/${file.id}/thumbnail?v=${h.thumbnailVersion(file)}`
  assert.equal((await fetch(url, { headers: h.auth, redirect: 'manual' })).status, 202)
  const job = await worker.client.claim(signal)
  assert.ok(job)
  const output = await sharp(image).webp().toBuffer()
  await assert.rejects(other.client.result(job, { output, signal }))
  const endpoint = `${h.workerUrl}/jobs/${job.id}/result`
  const headers = { Authorization: `Bearer ${worker.token}`, 'X-Worker-Lease': job.lease, 'Content-Type': 'application/json' }
  const malformed = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ action: 'sign', digest: 'bad', bytes: 1 }) })
  assert.equal(malformed.status, 400)
  assert.equal((await fetch(endpoint, { method: 'PUT', headers: { ...headers, 'Content-Type': 'image/webp' }, body: output })).status, 404)
  await h.prisma.mediaJob.update({ where: { id: job.id }, data: { leaseExpiresAt: new Date(0) } })
  await assert.rejects(worker.client.result(job, { output, signal }))
  await assert.rejects(worker.client.renew(job, signal))
  assert.equal(h.store.operations.filter(op => op.method === 'PUT').length, 0)
  const row = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.equal(row.outputKey, null)
  assert.equal(row.outputBytes, null)
  assert.deepEqual(await readdir(h.dir), [])
})


test.skipIf(!process.env.MEDIA_TEST_DATABASE_URL)('a lease stays pinned across tickets and rejects publication after source replacement', async () => {
  const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: 'red' } }).png().toBuffer()
  const h = await setupTrust()
  const worker = await h.registerWorker('Generation worker', ['image.thumbnail'])
  const signal = AbortSignal.timeout(30_000)
  await worker.client.heartbeat({ formats: ['image/png'], signal })
  const file = await h.createFile('fixture.png', image, 'image/png')
  const url = `${h.base}/files/${file.id}/thumbnail?v=${h.thumbnailVersion(file)}`
  assert.equal((await fetch(url, { headers: h.auth, redirect: 'manual' })).status, 202)
  const job = await worker.client.claim(signal)
  assert.ok(job)
  const headers = { Authorization: `Bearer ${worker.token}`, 'X-Worker-Lease': job.lease }
  const input = `${h.workerUrl}/jobs/${job.id}/input`
  const getInput = () => fetch(input, { headers: { ...headers, Range: 'bytes=0-0' } })
  const first = await getInput()
  assert.equal(first.status, 200)
  const ticket = await first.json() as { etag: string }
  assert.equal((await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).sourceEtag, ticket.etag)
  const output = await sharp(image).webp().toBuffer()
  const digest = createHash('sha256').update(output).digest('hex')
  const resultUrl = `${h.workerUrl}/jobs/${job.id}/result`
  const result = (action: 'sign' | 'ack') => fetch(resultUrl, { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ action, bytes: output.length, digest }) })
  const sign = await result('sign')
  assert.equal(sign.status, 200)
  const put = await sign.json() as { url: string; headers: Record<string, string> }
  assert.equal((await fetch(put.url, { method: 'PUT', headers: put.headers, body: output, redirect: 'error' })).status, 200)
  const original = h.store.objects.get(file.providerFileId)
  assert.ok(original)
  const replacement = Buffer.from(original.body)
  replacement[replacement.length - 1] ^= 1
  h.store.objects.set(file.providerFileId, { ...original, body: replacement })
  assert.equal((await getInput()).status, 409)
  assert.equal((await result('sign')).status, 409)
  assert.equal((await result('ack')).status, 409)
  const row = await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })
  assert.equal(row.status, 'leased')
  assert.equal(row.outputKey, null)
  assert.equal(row.sourceEtag, ticket.etag)
  await worker.client.fail(job, { code: 'WORKER_FAILED', signal })
  await h.prisma.mediaJob.update({ where: { id: job.id }, data: { availableAt: new Date(0) } })
  await h.prisma.registeredWorker.update({ where: { id: worker.worker.id }, data: { mediaCooldownUntil: null } })
  const next = await worker.client.claim(signal)
  assert.ok(next)
  assert.equal(next.id, job.id)
  assert.equal((await h.prisma.mediaJob.findUniqueOrThrow({ where: { id: job.id } })).sourceEtag, null)
  const nextInput = await fetch(input, { headers: { Authorization: `Bearer ${worker.token}`, 'X-Worker-Lease': next.lease, Range: 'bytes=0-0' } })
  assert.equal(nextInput.status, 200)
  const nextTicket = await nextInput.json() as { etag: string }
  assert.notEqual(nextTicket.etag, ticket.etag)
})
