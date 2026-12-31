import { onTestFinished, spyOn, test } from 'bun:test'
import { S3Client } from '@aws-sdk/client-s3'
import type { File, Prisma } from '@prisma/client'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'
import { verificationDeadlineMs, verificationHeartbeatHeader, verificationLeaseMs } from '../src/modules/verification/lease-policy.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  TRANSFER_REMOTE_WORKER_ID: 'worker', TRANSFER_REMOTE_TASKS: 'image.transfer' })
const { prisma } = await import('../src/config/prisma.js')
const { acceptVerifiedDigest } = await import('../src/modules/uploads/content-verification.js')
const { verificationRouter } = await import('../src/modules/uploads/verification-queue.js')
const direct = await import('../src/modules/verification/direct-s3.js')
const pinned = { workerId: 'worker', ownerId: 'owner', credentialHash: 'credential', tasks: ['image.transfer'] }
const digest = 'a'.repeat(64)
function file(overrides: Partial<File> = {}): File {
  return { id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: 'object',
    status: 'active', deletedAt: null, sizeBytes: 12n, mimeType: 'application/octet-stream', checksum: null,
    compressedVersion: null, contentSha256: null, pendingSha256: digest, verifyAfter: new Date(Date.now() + verificationLeaseMs),
    originalSha256: null, originalSizeBytes: null, ...overrides } as File
}
function replace(model: object, name: string, value: unknown) {
  const old = Reflect.get(model, name); Reflect.set(model, name, value)
  onTestFinished(() => { Reflect.set(model, name, old) })
}

function setup(source: File, options: { count?: number; authorized?: boolean } = {}) {
  const writes: Prisma.FileUpdateManyArgs[] = []
  replace(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => run(prisma))
  replace(prisma, '$queryRaw', async () => [])
  replace(prisma.registeredWorker, 'findFirst', async () => options.authorized === false ? null : { processingGrants: ['image.rendition'] })
  replace(prisma.connectedAccount, 'updateMany', async (args: Prisma.ConnectedAccountUpdateManyArgs) => {
    assert.equal(args.where?.id, source.connectedAccountId)
    assert.equal(args.where?.userId, source.userId)
    assert.ok(args.where?.lastError)
    assert.equal(args.data.lastError, null)
    return { count: 1 }
  })
  replace(prisma.file, 'updateMany', async (args: Prisma.FileUpdateManyArgs) => { writes.push(args); return { count: options.count ?? 1 } })
  replace(prisma.file, 'findUniqueOrThrow', async () => source)
  return writes
}

async function verificationServer() {
  const app = express()
  app.use(express.json())
  app.use('/verification', verificationRouter(pinned))
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).end() })
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return (path: string, body: unknown, { lease, heartbeat }: { lease?: string; heartbeat?: boolean } = {}) =>
    fetch(`http://127.0.0.1:${address.port}/verification/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(lease ? { 'x-transfer-lease': lease } : {}),
        ...(heartbeat ? { [verificationHeartbeatHeader]: '1' } : {}) },
      body: JSON.stringify(body),
    })
}

async function claim(post: Awaited<ReturnType<typeof verificationServer>>, heartbeat = true) {
  const response = await post('claim', {}, { heartbeat })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get(verificationHeartbeatHeader), heartbeat ? '1' : null)
  return await response.json() as { lease: string; inputBytes: number; input: { etag: string; url: string } }
}

test('publishes matching worker evidence and fences every source field', async () => {
  const source = file()
  const writes = setup(source)
  const send = spyOn(S3Client.prototype, 'send')
  onTestFinished(() => send.mockRestore())
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned }), true)
  assert.equal(send.mock.calls.length, 0)
  assert.deepEqual(writes[0].where, { id: source.id, userId: source.userId, connectedAccountId: source.connectedAccountId,
    provider: source.provider, providerFileId: source.providerFileId, sizeBytes: source.sizeBytes, checksum: source.checksum,
    mimeType: source.mimeType, compressedVersion: null, contentSha256: null, pendingSha256: source.pendingSha256,
    verifyAfter: source.verifyAfter, status: 'active', deletedAt: null,
    connectedAccount: { userId: source.userId, provider: source.provider, status: 'connected' }, user: { status: 'active' } })
  assert.deepEqual(writes[0].data, { contentSha256: digest, originalSha256: digest, originalSizeBytes: source.sizeBytes,
    pendingSha256: null, verifyAfter: null })
})

test('accepts evidence once but isolates a mismatched upload and blocks publication', async () => {
  const source = file({ pendingSha256: 'b'.repeat(64) })
  const writes = setup(source)
  const stopped: Record<string, unknown> = {}
  for (const model of ['compressionJob', 'archiveJob', 'aiJob', 'mediaJob', 'uploadSession'] as const) {
    const original = prisma[model].updateMany
    Reflect.set(prisma[model], 'updateMany', async ({ data, where }: { data: { status: string }; where: { userId: string } }) => {
      assert.equal(where.userId, source.userId)
      stopped[model] = data.status
      return { count: 1 }
    })
    onTestFinished(() => { Reflect.set(prisma[model], 'updateMany', original) })
  }
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned, detectedType: 'image/png' }), true)
  assert.equal(writes[0].where?.pendingSha256, source.pendingSha256)
  assert.deepEqual(writes[0].data, { status: 'integrity_failed', contentSha256: digest, verifyAfter: null })
  assert.deepEqual(stopped, { compressionJob: 'failed', aiJob: 'failed',
    uploadSession: 'integrity_failed', mediaJob: 'cancelled', archiveJob: 'failed' })
})

test('rejects evidence from an obsolete lease before isolating an upload', async () => {
  const source = file({ pendingSha256: 'b'.repeat(64) })
  const writes = setup(source, { count: 0 })
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned }), false)
  assert.equal(writes.length, 1)
})

test('compressed rows retain original identity', async () => {
  const source = file({ compressedVersion: 'version', sizeBytes: 0n })
  const writes = setup(source)
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned }), true)
  assert.deepEqual(writes[0].data, { contentSha256: digest, pendingSha256: null, verifyAfter: null })
})

test('rejects stale versions and revoked worker authorization', async () => {
  const source = file()
  const writes = setup(source, { count: 0 })
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned }), false)
  assert.equal(writes.length, 1)
})

test('rejects revoked worker before publication', async () => {
  const source = file()
  const writes = setup(source, { authorized: false })
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned }), false)
  assert.equal(writes.length, 0)
})

test('does not publish digest evidence after the claim expires', async () => {
  const source = file({ verifyAfter: new Date(Date.now() - 1000) })
  const writes = setup(source)
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned }), false)
  assert.equal(writes.length, 0)
})

test('rejects invalid digests, other providers and other owners', async () => {
  const source = file()
  const writes = setup(source)
  assert.equal(await acceptVerifiedDigest(source, { digest: 'bad', pinned }), false)
  assert.equal(await acceptVerifiedDigest(file({ provider: 'google_drive' }), { digest, pinned }), false)
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned: { ...pinned, ownerId: 'other' } }), false)
  assert.equal(writes.length, 0)
})


test('verification router leases a pinned source and rechecks before publishing, without reading content', async () => {
  const source = file({ updatedAt: new Date(), verifyAfter: new Date(Date.now() - 1000) })
  const writes = setup(source)
  replace(prisma.file, 'findFirst', async () => source)
  replace(prisma.compressionJob, 'findFirst', async () => null)
  replace(prisma.privateArtifact, 'findFirst', async () => null)
  let rechecks = 0
  let releases = 0
  let changed = false
  const pin = spyOn(direct, 'pinVerificationSource').mockResolvedValue({
    input: { url: 'https://storage.invalid/object', etag: '"etag"' },
    generation: { version: null, etag: '"etag"', modifiedMs: undefined, mime: undefined },
    recheck: async () => { rechecks++; if (changed) throw new Error('Source changed') }, release: () => { releases++ },
  })
  onTestFinished(() => pin.mockRestore())
  const send = spyOn(S3Client.prototype, 'send')
  onTestFinished(() => send.mockRestore())
  const post = await verificationServer()
  const payload = await claim(post, false)
  assert.equal(payload.inputBytes, Number(source.sizeBytes))
  assert.equal(payload.input.etag, '"etag"')
  assert.equal((await post('claim', {})).status, 204)
  assert.equal((await post('renew', {}, { lease: payload.lease })).status, 409)
  assert.equal((await post('complete', { digest }, { lease: 'wrong' })).status, 409)
  assert.equal((await post('complete', { digest }, payload)).status, 204)
  assert.equal(rechecks, 1)
  assert.equal(releases, 1)
  assert.equal(send.mock.calls.length, 0)
  assert.equal(writes.length, 2)
  assert.notEqual(writes[1].where?.verifyAfter, source.verifyAfter)
  assert.equal((await post('complete', { digest }, payload)).status, 409)
  const second = await claim(post, false)
  changed = true
  assert.equal((await post('complete', { digest }, second)).status, 500)
  assert.equal(writes.length, 4)
  assert.equal(writes[3].data.contentSha256, undefined)
  assert.ok(writes[3].data.verifyAfter instanceof Date)
  assert.equal(releases, 2)
  const third = await claim(post, false)
  assert.equal((await post('release', {}, second)).status, 409)
  assert.equal((await post('release', {}, third)).status, 204)
  assert.equal(releases, 3)
  assert.equal(writes[5].data.contentSha256, undefined)
  assert.equal((await post('complete', { digest }, third)).status, 409)
})

function manualClock() {
  let time = Date.now()
  const clock = spyOn(Date, 'now').mockImplementation(() => time)
  onTestFinished(() => clock.mockRestore())
  return (now: number) => { time = now }
}

function mockQueue(rows: File[], afterWrite?: () => void) {
  replace(prisma.file, 'findFirst', async ({ where }: { where: { id?: string; verifyAfter?: { lte: Date } } }) => {
    const row = rows.find(row => where.id ? row.id === where.id : row.verifyAfter !== null && row.verifyAfter <= (where.verifyAfter?.lte ?? new Date(0)))
    return row ? { ...row } : null
  })
  replace(prisma.file, 'updateMany', async ({ where, data }: Prisma.FileUpdateManyArgs) => {
    const row = rows.find(row => row.id === where?.id)
    if (!row || !(where?.verifyAfter instanceof Date) || where.verifyAfter.getTime() !== row.verifyAfter?.getTime()) return { count: 0 }
    if (data.verifyAfter === null || data.verifyAfter instanceof Date) row.verifyAfter = data.verifyAfter
    afterWrite?.()
    return { count: 1 }
  })
  replace(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => {
    const expiries = rows.map(row => row.verifyAfter)
    try { return await run(prisma) } catch (error) {
      rows.forEach((row, i) => { row.verifyAfter = expiries[i] })
      throw error
    }
  })
}

function mockEmptyOutputs() {
  replace(prisma.compressionJob, 'findFirst', async () => null)
  replace(prisma.privateArtifact, 'findFirst', async () => null)
}

function mockSource(source: File) {
  return { input: { url: `https://storage.invalid/${source.providerFileId}`, etag: '"etag"' },
    generation: { version: null, etag: '"etag"', modifiedMs: 1000, mime: 'image/webp' },
    recheck: async () => undefined, release: () => undefined }
}

test('lost short claims leave an independent slot and become eligible on a fresh coordinator', async () => {
  const setTime = manualClock()
  const now = Date.now()
  const rows = ['first', 'second'].map(id => file({ id, providerFileId: id, verifyAfter: new Date(now - 1000) }))
  mockQueue(rows)
  mockEmptyOutputs()
  const staging = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const pin = spyOn(direct, 'pinVerificationSource').mockImplementation(async source => {
    if (source.id === 'first') { staging.resolve(); await finish.promise }
    return mockSource(source)
  })
  onTestFinished(() => pin.mockRestore())
  const post = await verificationServer()
  const firstRequest = claim(post)
  await staging.promise
  try {
    const second = await claim(post)
    assert.equal(second.input.url, 'https://storage.invalid/second')
    assert.equal((await post('claim', {}, { heartbeat: true })).status, 204)
    assert.equal((await post('release', {}, second)).status, 204)
  } finally { finish.resolve() }
  const first = await firstRequest
  assert.equal(rows[0].verifyAfter?.getTime(), now + verificationLeaseMs)
  const restarted = await verificationServer()
  assert.equal((await restarted('claim', {}, { heartbeat: true })).status, 204)
  setTime(now + verificationLeaseMs)
  const recovered = await claim(restarted)
  assert.equal(recovered.input.url, first.input.url)
  assert.notEqual(recovered.lease, first.lease)
  assert.equal((await post('renew', {}, first)).status, 409)
  assert.equal((await post('complete', { digest }, first)).status, 409)
  assert.equal((await restarted('release', {}, recovered)).status, 204)
  const remaining = await claim(post)
  assert.equal((await post('release', {}, remaining)).status, 204)
})

test('renewal CAS keeps the current deadline, caps extensions and rolls back a late update', async () => {
  const setTime = manualClock()
  const now = Date.now()
  const source = file({ verifyAfter: new Date(now - 1000) })
  let waitedUntil: number | undefined
  mockQueue([source], () => { if (waitedUntil !== undefined) setTime(waitedUntil) })
  mockEmptyOutputs()
  const pin = spyOn(direct, 'pinVerificationSource').mockImplementation(async source => mockSource(source))
  onTestFinished(() => pin.mockRestore())
  const post = await verificationServer()
  const active = await claim(post)
  const hard = now + verificationDeadlineMs
  let next = now + verificationLeaseMs
  while (next < hard) {
    setTime(next - 1000)
    assert.equal((await post('renew', {}, active)).status, 204)
    next = Math.min(next - 1000 + verificationLeaseMs, hard)
    assert.equal(source.verifyAfter?.getTime(), next)
  }
  setTime(hard - 1)
  assert.equal((await post('renew', {}, active)).status, 204)
  assert.equal(source.verifyAfter?.getTime(), hard)
  setTime(hard)
  assert.equal((await post('complete', { digest }, active)).status, 409)
  const second = await claim(post)
  setTime(hard + 1000)
  const deadline = source.verifyAfter?.getTime()
  waitedUntil = deadline
  assert.equal((await post('renew', {}, second)).status, 409)
  assert.equal(source.verifyAfter?.getTime(), deadline)
  waitedUntil = undefined
  const superseded = await claim(post)
  const differentLease = new Date(Date.now() + verificationLeaseMs + 2)
  source.verifyAfter = differentLease
  assert.equal((await post('renew', {}, superseded)).status, 409)
  assert.equal(source.verifyAfter, differentLease)
})

test('ready derivatives and private artifacts get turns ahead of an upload backlog', async () => {
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { validationFingerprint } = await import('../src/modules/compression/worker-proof.js')
  const setTime = manualClock()
  const now = Date.now()
  const ready = new Date(now - 1000)
  const parent = file({ id: 'parent', verifyAfter: null, pendingSha256: null, contentSha256: digest })
  mockQueue([file({ id: 'upload-a', providerFileId: 'upload-a', verifyAfter: ready }),
    file({ id: 'upload-b', providerFileId: 'upload-b', verifyAfter: ready }), parent])
  const etag = '"etag"'
  const output = { id: 'derivative', userId: parent.userId, file: parent, sourceVersion: sourceVersion(parent),
    workerId: null, partialFrames: null, sourceEtag: null, objectId: 'derivative', outputBytes: 17n,
    outputEtag: etag, sha256: digest, outputMime: 'image/webp', outputVerifyAfter: ready, workerProof: '' }
  output.workerProof = validationFingerprint(output, etag)
  const objectKey = `.9drive-private/thumb/00000000-0000-0000-0000-000000000000/${digest}/${digest}.webp`
  const artifact = { id: 'private', fileId: parent.id, userId: parent.userId, accountId: parent.connectedAccountId,
    objectKey, verifiedEtag: etag, verifiedVersion: null, digest, bytes: 20n, verifyAfter: ready }
  replace(prisma.compressionJob, 'findFirst', async () => ({ ...output }))
  replace(prisma.privateArtifact, 'findFirst', async () => ({ ...artifact }))
  replace(prisma.compressionJob, 'updateMany', async ({ where, data }: Prisma.CompressionJobUpdateManyArgs) => {
    if (!(where?.outputVerifyAfter instanceof Date) || where.outputVerifyAfter.getTime() !== output.outputVerifyAfter.getTime()) return { count: 0 }
    if (data.outputVerifyAfter instanceof Date) output.outputVerifyAfter = data.outputVerifyAfter
    return { count: 1 }
  })
  replace(prisma.privateArtifact, 'updateMany', async ({ where, data }: Prisma.PrivateArtifactUpdateManyArgs) => {
    if (!(where?.verifyAfter instanceof Date) || where.verifyAfter.getTime() !== artifact.verifyAfter.getTime()) return { count: 0 }
    if (data.verifyAfter instanceof Date) artifact.verifyAfter = data.verifyAfter
    return { count: 1 }
  })
  const pin = spyOn(direct, 'pinVerificationSource').mockImplementation(async source => mockSource(source))
  onTestFinished(() => pin.mockRestore())
  const post = await verificationServer()
  for (const [index, key] of ['upload-a', 'derivative', objectKey, 'upload-b'].entries()) {
    const payload = await claim(post)
    assert.equal(payload.input.url, `https://storage.invalid/${key}`)
    setTime(now + (index + 1) * 1000)
    assert.equal((await post('renew', {}, payload)).status, 204)
    if (key === 'derivative') assert.equal(output.outputVerifyAfter.getTime(), Date.now() + verificationLeaseMs)
    if (key === objectKey) assert.equal(artifact.verifyAfter.getTime(), Date.now() + verificationLeaseMs)
    assert.equal((await post('release', {}, payload)).status, 204)
  }
})
