import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { directArtifactFixture, sha } from './direct-artifact-fixture.js'
import { outputName, acceptsOutputSize } from '../src/modules/compression/policy.js'

test('5% savings uses exact bytes even for large objects; names preserve basename', () => {
  for (const scale of [1n, 10n ** 15n]) {
    assert.ok(acceptsOutputSize({ task: 'image.compress', input: 100n * scale, output: 95n * scale }))
    assert.ok(!acceptsOutputSize({ task: 'image.compress', input: 100n * scale, output: 95n * scale + 1n }))
    assert.ok(!acceptsOutputSize({ task: 'image.compress', input: 100n * scale, output: 100n * scale }))
  }
  assert.ok(!acceptsOutputSize({ task: 'image.compress', input: 11n, output: 0n }))
  assert.equal(outputName('a.b.JPEG', { mime: 'image/webp', collisionIndex: 1 }), 'a.b (1).webp')
  assert.equal(Array.from(outputName('🎥'.repeat(255), { mime: 'video/mp4' })).length, 255)
})

const url = process.env.COMPRESSION_TEST_DATABASE_URL

test.skipIf(!url)('compression HTTP: trusted external leases, direct S3 and verified worker handoff', async () => {
  const db = new URL(url!)
  assert.equal(db.hostname, '127.0.0.1')
  assert.equal(db.pathname, '/compression_verify')
  const workerId = randomUUID(), otherWorkerId = randomUUID(), untrustedId = randomUUID()
  const builtinToken = randomBytes(32).toString('hex')
  Object.assign(process.env, { DATABASE_URL: db.href, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: randomUUID(),
    TOKEN_ENCRYPTION_KEY: randomUUID(), COMPRESSION_WORKER_TOKEN: builtinToken, AI_ENABLED: 'false',
    TRUSTED_COMPRESSION_WORKER_ID: `${workerId},${otherWorkerId}` })
  const { prisma } = await import('../src/config/prisma.js')
  const { app } = await import('../src/app.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const { validationFingerprint } = await import('../src/modules/compression/worker-proof.js')
  const store = await directArtifactFixture()
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const userId = randomUUID(), otherId = randomUUID()
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await prisma.compressionObject.deleteMany({ where: { userId: { in: [userId, otherId] } } })
    await prisma.user.deleteMany({ where: { id: { in: [userId, otherId] } } })
    await prisma.$disconnect()
    await store.close()
  })
  assert.equal(await prisma.user.count(), 0, 'requires an empty disposable database')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const base = `http://127.0.0.1:${address.port}`
  async function owner(id: string) {
    await prisma.user.create({ data: { id, name: 'Fixture', email: `${id}@example.invalid`, passwordHash: 'unused' } })
    const session = await prisma.userSession.create({ data: { userId: id, refreshTokenHash: randomUUID(), expiresAt: new Date(Date.now() + 180_000) } })
    return signAccessToken({ sub: id, sid: session.id })
  }
  const ownerToken = await owner(userId), otherOwner = await owner(otherId)
  const workerToken = randomBytes(32).toString('hex'), otherToken = randomBytes(32).toString('hex'), untrustedToken = randomBytes(32).toString('hex')
  for (const [id, ownerId, token] of [[workerId, userId, workerToken], [otherWorkerId, otherId, otherToken], [untrustedId, userId, untrustedToken]]) {
    await prisma.registeredWorker.create({ data: { id, userId: ownerId, name: id, status: 'active', managedKey: null,
      grants: [], credentialHash: tokenHash(token), compressionGrants: ['image.compress'] } })
  }
  const seed = await store.seed(userId)
  const original = Buffer.alloc(2048, 0x5a)
  const file = await seed('source.png', original, 'image/png')
  await prisma.file.update({ where: { id: file.id }, data: { contentSha256: sha(original), pendingSha256: null } })
  type Options = { method?: string; token?: string; lease?: string; body?: unknown; raw?: Buffer }
  function call(path: string, options: Options = {}) {
    const headers: Record<string, string> = {}
    if (options.token) headers.Authorization = `Bearer ${options.token}`
    if (options.lease) headers['X-Worker-Lease'] = options.lease
    if (options.body !== undefined) headers['Content-Type'] = 'application/json'
    if (options.raw !== undefined) headers['Content-Type'] = 'application/octet-stream'
    return fetch(base + path, { method: options.method ?? 'GET', headers,
      ...(options.raw !== undefined ? { body: new Uint8Array(options.raw) } : options.body !== undefined ? { body: JSON.stringify(options.body) } : {}) })
  }
  async function json<T = unknown>(input: Promise<Response>): Promise<T> {
    const res = await input
    assert.ok(res.ok, `HTTP ${res.status}`)
    return await res.json() as T
  }
  async function error(input: Promise<Response>, status: number, code?: string) {
    const res = await input
    assert.equal(res.status, status)
    if (code) assert.equal((await res.json() as { code: string }).code, code)
  }
  const admin = '/compression', api = '/worker/v2/compression'
  const heartbeat = (token: string, tasks = ['image.compress']) => call(api + '/heartbeat', {
    method: 'POST', token, body: { protocolVersion: 2, capabilities: { tasks, concurrency: 1 } },
  })
  await error(heartbeat(builtinToken), 401, 'COMPRESSION_AUTH')
  await error(heartbeat(untrustedToken), 403, 'COMPRESSION_WORKER_UNTRUSTED')
  await error(heartbeat(workerToken, ['video.compress']), 401, 'COMPRESSION_AUTH')
  assert.equal((await heartbeat(workerToken)).status, 200)
  assert.equal((await heartbeat(otherToken)).status, 200)
  const list = await json<{ workers: { id: string }[] }>(call(admin, { token: ownerToken }))
  assert.ok(list.workers.every((row: { id: string }) => row.id !== 'builtin'))
  assert.ok(!JSON.stringify(list).includes(workerToken))
  const route = (image: { mode: string; workerId?: string }) => call(admin + '/routing', { method: 'PATCH', token: ownerToken, body: { routing: {
    'image.compress': image, 'video.compress': { mode: 'external-only' },
  } } })
  for (const rule of [{ mode: 'builtin-only' }, { mode: 'prefer-external' }, { mode: 'specific', workerId: 'builtin' },
    { mode: 'specific', workerId: otherWorkerId }]) await error(route(rule), 400, 'VALIDATION_ERROR')
  assert.equal((await route({ mode: 'specific', workerId })).status, 200)
  await error(call(`${admin}/workers/${otherWorkerId}/pause`, { method: 'POST', token: ownerToken, body: {} }), 404)
  const queue = (id: string, token = ownerToken) => json<{ queued: number }>(call(admin + '/jobs', {
    method: 'POST', token, body: { fileIds: [id], folderIds: [], expectedMode: 'review' },
  }))
  assert.equal((await queue(file.id, otherOwner)).queued, 0)
  assert.equal((await queue(file.id)).queued, 1)
  const claim = (token: string) => json<{ job: { id: string; leaseToken: string; directS3: boolean } | null }>(call(api + '/claim', { method: 'POST', token, body: {} }))
  assert.equal((await claim(otherToken)).job, null)
  const { job } = await claim(workerToken)
  assert.ok(job?.leaseToken && job.directS3)
  const jobPath = `${api}/jobs/${job.id}`
  const action = (path: string, body: unknown, token = workerToken, lease = job.leaseToken) =>
    call(jobPath + path, { method: 'POST', token, lease, body })
  const wrong = randomUUID()
  await error(action('/direct', { action: 'input' }, workerToken, wrong), 409, 'LEASE_STALE')
  await error(action('/direct', { action: 'input' }, otherToken), 409, 'LEASE_STALE')
  await error(call(jobPath + '/input', { token: workerToken, lease: job.leaseToken }), 404)
  await error(call(jobPath + '/output', { method: 'PUT', token: workerToken, lease: job.leaseToken, raw: Buffer.from('legacy') }), 404)
  const ticket = await json(action('/direct', { action: 'input' })) as { url: string; etag: string }
  assert.equal(new URL(ticket.url).protocol, 'https:')
  assert.equal(new URL(ticket.url).hostname, '127.0.0.1')
  const source = await fetch(ticket.url, { headers: { 'if-match': ticket.etag } })
  assert.equal(source.status, 200)
  assert.deepEqual(Buffer.from(await source.arrayBuffer()), original)
  assert.equal((await action('/renew', { progressPercent: 20, etaSeconds: 60 })).status, 200)
  await error(action('/complete', {}), 400)

  // The multipart upload itself is exercised by direct-compression-e2e. Seed its
  // completed metadata journal here so this test isolates the HTTP proof fence.
  const output = Buffer.from('verified compressed result')
  const key = `.9drive-private/compression/${randomUUID()}.webp`
  store.objects.set(key, { body: output, mime: 'image/webp' })
  const etag = `"${sha(output)}"`
  await prisma.compressionJob.update({ where: { id: job.id }, data: {
    objectId: key, outputBytes: BigInt(output.length), outputMime: 'image/webp', sha256: sha(output),
  } })
  await prisma.compressionObject.create({ data: { accountId: file.connectedAccountId, jobId: job.id, userId, objectId: key,
    bytes: BigInt(output.length), state: 'uploading', etag,
    session: encryptText(JSON.stringify({ id: key, upload: 'fixture-multipart', offset: String(output.length), parts: ['fixture-part'] })) } })
  const verified = await json(action('/direct', { action: 'verify' })) as { url: string; etag: string; sha256: string; sizeBytes: string }
  assert.equal(verified.sha256, sha(output))
  assert.equal(verified.sizeBytes, String(output.length))
  const outputResponse = await fetch(verified.url, { headers: { 'if-match': verified.etag } })
  assert.equal(outputResponse.status, 200)
  assert.deepEqual(Buffer.from(await outputResponse.arrayBuffer()), output)
  const proof = { sourceDigest: sha(original), outputDigest: sha(output), repaired: false, normalized: false }
  await error(action('/complete', { ...proof, sourceDigest: '0'.repeat(64) }), 409)
  await error(action('/complete', { ...proof, outputDigest: '0'.repeat(64) }), 409)
  await error(action('/complete', proof, otherToken), 409, 'LEASE_STALE')
  await error(action('/complete', proof, workerToken, wrong), 409, 'LEASE_STALE')
  await prisma.file.update({ where: { id: file.id }, data: { pendingSha256: '0'.repeat(64) } })
  await error(action('/complete', proof), 409)
  await prisma.file.update({ where: { id: file.id }, data: { pendingSha256: null } })
  assert.equal((await prisma.compressionJob.findUniqueOrThrow({ where: { id: job.id } })).status, 'leased')
  assert.equal((await action('/complete', proof)).status, 200)
  await error(action('/complete', proof), 409, 'LEASE_STALE')
  const completed = await prisma.compressionJob.findUniqueOrThrow({ where: { id: job.id }, include: { file: { include: { connectedAccount: true } } } })
  assert.equal(completed.status, 'review')
  assert.equal(completed.workerProof, validationFingerprint(completed, etag))
  assert.equal((await prisma.compressionObject.findFirstOrThrow({ where: { jobId: job.id } })).state, 'staged')
  await error(call(`${admin}/jobs/${job.id}/preview`, { method: 'POST', token: otherOwner, body: {} }), 409)
  const preview = await json<{ token: string }>(call(`${admin}/jobs/${job.id}/preview`, { method: 'POST', token: ownerToken, body: {} }))
  const redirect = await fetch(`${base}${admin}/jobs/${job.id}/output?token=${preview.token}`, { redirect: 'manual' })
  assert.equal(redirect.status, 307)
  assert.equal(new URL(redirect.headers.get('location')!).protocol, 'https:')
  assert.ok(store.operations.some(op => op.method === 'GET' && op.key === file.providerFileId))
  assert.ok(store.operations.some(op => op.method === 'HEAD' && op.key === key))

  // Expired leases and revoked registrations cannot renew tickets or proofs.
  const next = await seed('next.png', original, 'image/png')
  await prisma.file.update({ where: { id: next.id }, data: { contentSha256: sha(original), pendingSha256: null } })
  assert.equal((await queue(next.id)).queued, 1)
  const lost = (await claim(workerToken)).job
  assert.ok(lost)
  assert.ok(lost?.leaseToken)
  const lostPath = `${api}/jobs/${lost.id}`
  await prisma.compressionJob.update({ where: { id: lost.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } })
  await error(call(lostPath + '/direct', { method: 'POST', token: workerToken, lease: lost.leaseToken, body: { action: 'input' } }), 409, 'LEASE_STALE')
  await error(call(lostPath + '/complete', { method: 'POST', token: workerToken, lease: lost.leaseToken, body: proof }), 409, 'LEASE_STALE')
  await prisma.compressionJob.update({ where: { id: lost.id }, data: { leaseExpiresAt: new Date(Date.now() + 60_000) } })
  assert.equal((await call(lostPath + '/renew', { method: 'POST', token: workerToken, lease: lost.leaseToken, body: {} })).status, 200)
  assert.equal((await call(`${admin}/workers/${workerId}/revoke`, { method: 'POST', token: ownerToken, body: {} })).status, 204)
  await error(heartbeat(workerToken), 401, 'COMPRESSION_AUTH')
  await error(call(lostPath + '/renew', { method: 'POST', token: workerToken, lease: lost.leaseToken, body: {} }), 401, 'COMPRESSION_AUTH')
  const released = await prisma.compressionJob.findUniqueOrThrow({ where: { id: lost.id } })
  assert.equal(released.status, 'queued')
  assert.equal(released.errorCode, 'WORKER_REVOKED')
  assert.equal(released.leaseHash, null)
  const revoked = await prisma.registeredWorker.findUniqueOrThrow({ where: { id: workerId } })
  assert.equal(revoked.status, 'revoked')
  assert.equal(revoked.credentialHash, null)
}, 90_000)
