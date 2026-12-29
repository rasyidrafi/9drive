import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { directArtifactFixture, readDirectArtifact, sha } from './direct-artifact-fixture.js'

const url = process.env.COMPRESSION_TEST_DATABASE_URL
const tasks = ['image.rendition', 'video.rendition', 'video.frame'] as const

test.skipIf(!url)('processing HTTP uses external workers and signed S3 tickets with fenced receipts', async () => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  const root = await mkdtemp(join(tmpdir(), 'processing-integration-'))
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), AI_ENABLED: 'false', RENDITION_ROOT: root })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { dispatch } = await import('../src/modules/workers/dispatch.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { readReceipt } = await import('../src/modules/renditions/remote-artifacts.js')
  const { signArtifactGet } = await import('../src/modules/s3/direct-artifact.js')
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const store = await directArtifactFixture()
  const userId = randomUUID()
  const otherId = randomUUID()
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } })
    await prisma.$disconnect()
    await store.close()
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  async function owner(id: string) {
    await prisma.user.create({ data: { id, name: 'Fixture', role: 'admin', email: `${id}@example.invalid`, passwordHash: 'unused' } })
    const session = await prisma.userSession.create({ data: { userId: id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 180_000) } })
    return signAccessToken({ sub: id, sid: session.id })
  }
  const ownerToken = await owner(userId)
  const otherToken = await owner(otherId)
  const seed = await store.seed(userId)
  const bytes = Buffer.from('isolated processing input')
  const file = await seed('source.png', bytes, 'image/png')
  const sourceRef = { id: file.id, size: Number(file.sizeBytes), version: sourceVersion(file) }
  type Options = { method?: string; token?: string; lease?: string; body?: unknown; raw?: Buffer }
  function request(path: string, options: Options = {}) {
    const headers: Record<string, string> = {}
    if (options.token) headers.Authorization = `Bearer ${options.token}`
    if (options.lease) headers['X-Worker-Lease'] = options.lease
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (options.raw !== undefined) headers['Content-Type'] = 'application/octet-stream'
    return fetch(base + path, { method: options.method ?? 'GET', headers,
      ...(options.raw !== undefined ? { body: new Uint8Array(options.raw) } : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) })
  }
  async function json<T = unknown>(input: Promise<Response>): Promise<T> {
    const response = await input
    assert.ok(response.ok, `HTTP ${response.status}`)
    return await response.json() as T
  }
  async function error(input: Promise<Response>, status: number, code?: string) {
    const response = await input
    assert.equal(response.status, status)
    if (code) assert.equal((await response.json() as { code: string }).code, code)
  }
  const admin = '/system/workers/processing'
  const workerApi = '/worker/v2/processing'
  const route = (routing: Record<string, unknown>) => request(admin + '/routing', { method: 'PATCH', token: ownerToken, body: { routing } })
  const register = async (token: string, name: string, grants: readonly string[]) => {
    const response = await request(admin, { method: 'POST', token, body: { name, tasks: grants, trusted: true } })
    assert.equal(response.status, 201)
    return (await response.json() as { token: string }).token
  }
  const initial = await json<{ tasks: string[]; routing: Record<string, { mode: string }> }>(request(admin, { token: ownerToken }))
  assert.deepEqual(initial.tasks, [...tasks])
  for (const task of tasks) assert.equal(initial.routing[task].mode, 'external-only')
  for (const mode of ['automatic', 'prefer-builtin', 'prefer-external', 'builtin-only']) {
    await error(route({ 'image.rendition': { mode } }), 400, 'VALIDATION_ERROR')
  }
  const fullToken = await register(ownerToken, 'Full', tasks)
  const limitedToken = await register(ownerToken, 'Limited', ['image.rendition'])
  const foreignToken = await register(otherToken, 'Foreign', tasks)
  const workers = await json<{ workers: { name: string; id: string }[] }>(request('/system/workers', { token: ownerToken }))
  const full = workers.workers.find((item: { name: string }) => item.name === 'Full')
  const limited = workers.workers.find((item: { name: string }) => item.name === 'Limited')
  assert.ok(full && limited && full.id !== limited.id)
  assert.ok(!JSON.stringify(workers).includes(fullToken))
  const foreign = await prisma.registeredWorker.findFirstOrThrow({ where: { userId: otherId, name: 'Foreign' } })
  for (const id of [foreign.id, 'builtin', limited.id]) {
    await error(route({ 'video.frame': { mode: 'specific', workerId: id } }), 400, 'VALIDATION_ERROR')
  }
  const heartbeat = (token: string, granted: readonly string[]) => request(workerApi + '/heartbeat', {
    method: 'POST', token, body: { protocolVersion: 2, capabilities: { tasks: granted, concurrency: 1 } },
  })
  await error(heartbeat(limitedToken, tasks), 401, 'PROCESSING_AUTH')
  for (const [token, grants] of [[fullToken, tasks], [limitedToken, ['image.rendition']], [foreignToken, tasks]] as const) {
    assert.equal((await heartbeat(token, grants)).status, 200)
  }
  const claim = (token: string) => json<{ job: { id: string; task: string; leaseToken: string; inputBytes: string } | null }>(request(workerApi + '/claim', { method: 'POST', token, body: {} }))
  const call = (job: { id: string; leaseToken: string }, endpoint: string, token = fullToken, body: unknown = {}) =>
    request(`${workerApi}/jobs/${job.id}/${endpoint}`, { method: 'POST', token, lease: job.leaseToken, body })
  async function queued(task: string) {
    for (let i = 0; i < 100; i++) {
      const job = await prisma.processingJob.findFirst({ where: { userId, task, status: 'queued' }, orderBy: { createdAt: 'desc' } })
      if (job) return job
      await delay(25)
    }
    throw new Error('Job not queued')
  }
  async function claimed(token: string) {
    for (let i = 0; i < 100; i++) {
      const { job } = await claim(token)
      if (job) return job
      await delay(25)
    }
    throw new Error('Job not claimed')
  }
  const signal = AbortSignal.timeout(60_000)
  const outputDir = join(root, 'receipts')
  assert.equal((await route({ 'image.rendition': { mode: 'specific', workerId: full.id } })).status, 200)
  const pending = dispatch({ userId, task: 'image.rendition', sourceRef, outputDir, params: { mimeType: 'image/png' }, signal })
  void pending.catch(() => undefined)
  const waiting = await queued('image.rendition')
  assert.equal(waiting.executionMode, 'specific')
  assert.equal(waiting.targetWorkerId, full.id)
  assert.equal((await claim(limitedToken)).job, null)
  assert.equal((await claim(foreignToken)).job, null)
  const job = await claimed(fullToken)
  assert.equal(job.id, waiting.id)
  assert.equal(job.inputBytes, String(bytes.length))
  assert.deepEqual((await readdir(join(root, 'processing-v2', job.id))).sort(), ['output', 'source.json'])
  assert.ok(!(await readFile(join(root, 'processing-v2', job.id, 'source.json'))).includes(bytes))
  assert.deepEqual(await readdir(join(root, 'processing-v2', job.id, 'output')), [])
  assert.notEqual((await prisma.processingJob.findUniqueOrThrow({ where: { id: job.id } })).leaseHash, job.leaseToken)
  assert.equal((await claim(fullToken)).job, null)
  const path = `${workerApi}/jobs/${job.id}`
  const wrong = randomUUID()
  await error(request(path + '/input', { token: fullToken, lease: wrong }), 409, 'LEASE_STALE')
  await error(request(path + '/input', { token: limitedToken, lease: job.leaseToken }), 409, 'LEASE_STALE')
  await error(request(path + '/input', { token: foreignToken, lease: job.leaseToken }), 409, 'LEASE_STALE')
  await error(request(path + '/input', { token: 'invalid', lease: job.leaseToken }), 401, 'PROCESSING_AUTH')
  const input = await request(path + '/input', { token: fullToken, lease: job.leaseToken })
  assert.equal(input.status, 200)
  assert.equal(input.headers.get('x-9drive-input'), 's3')
  const ticket = await input.json() as { url: string; etag: string }
  const sourceUrl = new URL(ticket.url)
  assert.equal(sourceUrl.protocol, 'https:')
  assert.equal(sourceUrl.hostname, '127.0.0.1')
  const direct = await fetch(ticket.url, { headers: { 'if-match': ticket.etag } })
  assert.equal(direct.status, 200)
  assert.deepEqual(Buffer.from(await direct.arrayBuffer()), bytes)
  await error(request(path + '/output/preview.webp', { method: 'PUT', token: fullToken, lease: job.leaseToken, raw: Buffer.from('legacy') }), 404)
  await error(request(path + '/input', { method: 'POST', token: fullToken, lease: job.leaseToken, raw: bytes }), 404)
  const output = Buffer.from('isolated output artifact')
  const proof = { bytes: output.length, digest: sha(output) }
  await error(call(job, 'output/preview.webp', fullToken, { action: 'ack', ...proof }), 409, 'ARTIFACT_STALE')
  const signed = await json(call(job, 'output/preview.webp', fullToken, { action: 'sign', ...proof })) as { url: string; headers: Record<string, string> }
  assert.equal(new URL(signed.url).hostname, '127.0.0.1')
  assert.equal((await fetch(signed.url, { method: 'PUT', headers: signed.headers, body: new Uint8Array(output) })).status, 200)
  assert.equal((await call(job, 'output/preview.webp', fullToken, { action: 'ack', ...proof })).status, 204)
  assert.equal((await call(job, 'renew', fullToken, { progressPercent: 40 })).status, 200)
  assert.equal((await call(job, 'complete', fullToken, { result: { state: 'ready' } })).status, 200)
  await error(call(job, 'renew'), 409, 'LEASE_STALE')
  assert.deepEqual(await pending, { state: 'ready' })
  const receipt = await readReceipt(outputDir, { name: 'preview.webp', maxBytes: 1024 })
  assert.equal(receipt.digest, proof.digest)
  assert.deepEqual(await readDirectArtifact(await signArtifactGet(file, receipt), receipt), output)
  assert.notDeepEqual(await readFile(join(outputDir, 'preview.webp')), output)
  assert.ok(store.operations.some(op => op.method === 'GET' && op.key === file.providerFileId))
  assert.ok(store.operations.some(op => op.method === 'PUT' && op.key.startsWith('.9drive-private/processing/')))
  assert.deepEqual(await readdir(join(root, 'processing-v2')), [])

  // Expired leases do not authorize tickets or publication.
  assert.equal((await route({ 'image.rendition': { mode: 'external-only' } })).status, 200)
  const expiryAbort = new AbortController()
  const expiryPending = dispatch({ userId, task: 'image.rendition', sourceRef, outputDir: join(root, 'expiry'), params: {}, signal: expiryAbort.signal })
  void expiryPending.catch(() => undefined)
  await queued('image.rendition')
  const expiring = await claimed(fullToken)
  await prisma.processingJob.update({ where: { id: expiring.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } })
  await error(request(`${workerApi}/jobs/${expiring.id}/input`, { token: fullToken, lease: expiring.leaseToken }), 409, 'LEASE_STALE')
  await error(call(expiring, 'output/preview.webp', fullToken, { action: 'sign', ...proof }), 409, 'LEASE_STALE')
  await error(call(expiring, 'complete', fullToken, { result: {} }), 409, 'LEASE_STALE')
  expiryAbort.abort()
  await assert.rejects(expiryPending)

  const controller = new AbortController()
  const cancelled = dispatch({ userId, task: 'image.rendition', sourceRef, outputDir: join(root, 'cancel'), params: {}, signal: controller.signal })
  void cancelled.catch(() => undefined)
  await queued('image.rendition')
  const cancelJob = await claimed(fullToken)
  controller.abort()
  await assert.rejects(cancelled)
  const cancelRow = await prisma.processingJob.findUniqueOrThrow({ where: { id: cancelJob.id } })
  assert.equal(cancelRow.status, 'cancelled')
  assert.equal(cancelRow.leaseHash, null)
  await error(call(cancelJob, 'renew'), 409, 'LEASE_STALE')
  await error(call(cancelJob, 'output/preview.webp', fullToken, { action: 'sign', ...proof }), 409, 'LEASE_STALE')

  const revokedPending = dispatch({ userId, task: 'image.rendition', sourceRef, outputDir: join(root, 'revoke'), params: {}, signal })
  void revokedPending.catch(() => undefined)
  await queued('image.rendition')
  const revokeJob = await claimed(fullToken)
  assert.equal((await request(`${admin}/${full.id}/revoke`, { method: 'POST', token: ownerToken, body: {} })).status, 204)
  await assert.rejects(revokedPending)
  const revoked = await prisma.processingJob.findUniqueOrThrow({ where: { id: revokeJob.id } })
  assert.equal(revoked.status, 'cancelled')
  assert.equal(revoked.errorCode, 'WORKER_REVOKED')
  await error(heartbeat(fullToken, tasks), 401, 'PROCESSING_AUTH')
  await error(call(revokeJob, 'renew'), 401, 'PROCESSING_AUTH')
}, 90_000)
