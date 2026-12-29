import { onTestFinished, spyOn, test } from 'bun:test'
import { S3Client } from '@aws-sdk/client-s3'
import type { File, Prisma } from '@prisma/client'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  MEDIA_RECOVERY_REMOTE_WORKER_ID: 'worker', MEDIA_RECOVERY_REMOTE_TASKS: 'image.recovery' })
const { prisma } = await import('../src/config/prisma.js')
const { acceptVerifiedDigest } = await import('../src/modules/uploads/content-verification.js')
const pinned = { workerId: 'worker', ownerId: 'owner', credentialHash: 'credential', tasks: ['image.recovery'] }
const digest = 'a'.repeat(64)
function file(overrides: Partial<File> = {}): File {
  return { id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: 'object',
    status: 'active', deletedAt: null, sizeBytes: 12n, mimeType: 'application/octet-stream', checksum: null,
    compressedVersion: null, contentSha256: null, pendingSha256: digest, verifyAfter: new Date(),
    originalSha256: null, originalSizeBytes: null, ...overrides } as File
}
function setup(source: File, options: { count?: number; authorized?: boolean } = {}) {
  const writes: Prisma.FileUpdateManyArgs[] = []
  const replace = (model: object, name: string, value: unknown) => {
    const old = Reflect.get(model, name); Reflect.set(model, name, value)
    onTestFinished(() => { Reflect.set(model, name, old) })
  }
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
  for (const model of ['compressionJob', 'archiveJob', 'mediaRecoveryJob', 'aiJob', 'mediaJob', 'uploadSession'] as const) {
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
  assert.deepEqual(stopped, { compressionJob: 'failed', mediaRecoveryJob: 'UNAVAILABLE', aiJob: 'failed',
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

test('rejects invalid digests, other providers and other owners', async () => {
  const source = file()
  const writes = setup(source)
  assert.equal(await acceptVerifiedDigest(source, { digest: 'bad', pinned }), false)
  assert.equal(await acceptVerifiedDigest(file({ provider: 'google_drive' }), { digest, pinned }), false)
  assert.equal(await acceptVerifiedDigest(source, { digest, pinned: { ...pinned, ownerId: 'other' } }), false)
  assert.equal(writes.length, 0)
})


test('verification router leases a pinned source and rechecks before publishing, without reading content', async () => {
  const direct = await import('../src/modules/recovery/direct-s3.js')
  const { verificationRouter } = await import('../src/modules/uploads/verification-queue.js')
  const source = file({ updatedAt: new Date(), verifyAfter: new Date(Date.now() - 1000) })
  const writes = setup(source)
  const oldFind = prisma.file.findFirst
  Reflect.set(prisma.file, 'findFirst', async () => source)
  onTestFinished(() => { Reflect.set(prisma.file, 'findFirst', oldFind) })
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
  const app = express()
  app.use(express.json())
  app.use('/verification', verificationRouter(pinned))
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => { res.status(500).end() })
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}/verification`
  const post = (path: string, body: unknown, lease?: string) => fetch(`${origin}/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(lease ? { 'x-recovery-lease': lease } : {}) },
    body: JSON.stringify(body),
  })
  const claim = await post('claim', {})
  assert.equal(claim.status, 200)
  const payload = await claim.json() as { lease: string; inputBytes: number; input: { etag: string } }
  assert.equal(payload.inputBytes, Number(source.sizeBytes))
  assert.equal(payload.input.etag, '"etag"')
  assert.equal((await post('claim', {})).status, 204)
  assert.equal((await post('complete', { digest }, 'wrong')).status, 409)
  assert.equal((await post('complete', { digest }, payload.lease)).status, 204)
  assert.equal(rechecks, 1)
  assert.equal(releases, 1)
  assert.equal(send.mock.calls.length, 0)
  assert.equal(writes.length, 2)
  assert.notEqual(writes[1].where?.verifyAfter, source.verifyAfter)
  assert.equal((await post('complete', { digest }, payload.lease)).status, 409)
  const second = await (await post('claim', {})).json() as { lease: string }
  changed = true
  assert.equal((await post('complete', { digest }, second.lease)).status, 500)
  assert.equal(writes.length, 4)
  assert.equal(writes[3].data.contentSha256, undefined)
  assert.ok(writes[3].data.verifyAfter instanceof Date)
  assert.equal(releases, 2)
  const third = await (await post('claim', {})).json() as { lease: string }
  assert.equal((await post('release', {}, second.lease)).status, 409)
  assert.equal((await post('release', {}, third.lease)).status, 204)
  assert.equal(releases, 3)
  assert.equal(writes[5].data.contentSha256, undefined)
  assert.equal((await post('complete', { digest }, third.lease)).status, 409)
})
