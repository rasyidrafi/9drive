import { test, spyOn, onTestFinished, mock } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { S3Client, HeadObjectCommand, GetObjectCommand, ListPartsCommand } from '@aws-sdk/client-s3'

// Covers slice A+B of the Filen empty-ETag fix:
//  (a) output HEAD flips strong->"" between persistPart and complete, yet handoff succeeds
//  (b) output HEAD is "" at complete with wrong modified/size/digest still conflicts
//  (c) worker verify accepts a dated ticket and rejects a wrong-hash body
//  (d) a finishing failure preserves objectId+sha so the next attempt re-verifies
//      instead of declaring a fresh object (no new planId/object row)

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@127.0.0.1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

const modifiedMs = Date.UTC(2026, 1, 1)
const outputDigest = 'b'.repeat(64)
const sourceDigest = 'a'.repeat(64)
const datedPin = `modified:${modifiedMs}:${outputDigest}`

// ---------------------------------------------------------------------------
// (a)+(b): provider pins + direct verification + handoff, via real S3 HEADs
// ---------------------------------------------------------------------------
// Reuse the compression-s3 harness pattern: real provider/direct/worker-proof
// modules, stubbed prisma + S3Client.send.
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')
const { inspectOutput, inspectOutputForRead, sameOutputPin, outputPin } = require('../src/modules/compression/provider.js') as typeof import('../src/modules/compression/provider.js')
const { directTransfer } = require('../src/modules/compression/direct.js') as typeof import('../src/modules/compression/direct.js')
const { validationFingerprint, handoffValidated } = require('../src/modules/compression/worker-proof.js') as typeof import('../src/modules/compression/worker-proof.js')

function stub(target: object, name: string, fn: (...args: any[]) => unknown) {
  const original = Reflect.get(target, name)
  Reflect.set(target, name, fn)
  onTestFinished(() => { Reflect.set(target, name, original) })
}

function account() {
  return { id: 'account', userId: 'owner', status: 'connected', provider: 's3' }
}

function fileFixture() {
  const file = {
    id: 'file', userId: 'owner', status: 'active', deletedAt: null, provider: 's3',
    providerFileId: 'source', connectedAccountId: 'account', name: 'source.png',
    mimeType: 'image/png', sizeBytes: 2000n, checksum: '"source"',
    contentSha256: sourceDigest, pendingSha256: null,
    connectedAccount: account(),
  }
  return file
}

function jobFixture(overrides: Record<string, unknown> = {}) {
  const file = fileFixture() as never
  return {
    id: 'job', userId: 'owner', fileId: 'file', workerId: 'worker', leaseHash: 'hash',
    leaseExpiresAt: new Date(Date.now() + 120_000), status: 'leased', task: 'image.compress',
    mode: 'review', originalBytes: 2000n, mimeType: 'image/png', sourceVersion: sourceVersion(fileFixture() as never),
    sourceEtag: '"source"', objectId: 'output', outputBytes: 1000n, outputMime: 'image/webp',
    sha256: outputDigest, outputEtag: null, outputModifiedAt: null, workerProof: null,
    partialFrames: null, attempt: 1, file,
    ...overrides,
  } as never
}

// Mutable HEAD fixture shared by the tests below.
const head = { etag: '"output"', modifiedMs, size: 1000 }

function installHeadStub() {
  stub(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    bucket: 'fixture', region: 'us-east-1',
    accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture'), quotaBytes: null,
  }))
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand | ListPartsCommand) => {
    if (command instanceof ListPartsCommand) return { Parts: [] }
    assert.ok(command instanceof HeadObjectCommand)
    const key = command.input.Key ?? ''
    if (key === 'source') return { $metadata: { httpStatusCode: 200 }, ETag: '"source"', LastModified: new Date(modifiedMs), ContentLength: 2000, ContentType: 'image/png' }
    return { $metadata: { httpStatusCode: 200 }, ETag: head.etag, LastModified: new Date(head.modifiedMs), ContentLength: head.size, ContentType: 'image/webp' }
  })
  onTestFinished(() => { send.mockRestore() })
}

test('outputPin/sameOutputPin bind size+modified+digest and reject mismatches', () => {
  const info = { id: 'output', size: 1000n, mimeType: 'image/webp', checksum: '""', etag: '""', modifiedMs, observedEtag: '""' }
  assert.equal(outputPin(info as never, outputDigest), datedPin)
  assert.ok(sameOutputPin(datedPin, info as never, { digest: outputDigest, size: 1000n }))
  assert.ok(!sameOutputPin(datedPin, info as never, { digest: 'c'.repeat(64), size: 1000n }))
  assert.ok(!sameOutputPin(datedPin, { ...info, modifiedMs: modifiedMs + 1000 } as never, { digest: outputDigest, size: 1000n }))
  assert.ok(!sameOutputPin(datedPin, { ...info, size: 999n } as never, { digest: outputDigest, size: 1000n }))
  // Legacy strong row: known timestamp binds the flipped generation.
  assert.ok(sameOutputPin('"output"', info as never, { digest: outputDigest, size: 1000n, knownModifiedMs: modifiedMs }))
  assert.ok(!sameOutputPin('"output"', info as never, { digest: outputDigest, size: 1000n }))
  assert.ok(!sameOutputPin('"output"', { ...info, etag: '"other"', observedEtag: '"other"' } as never, { digest: outputDigest, size: 1000n, knownModifiedMs: modifiedMs }))
  // A "" ETag alone never verifies.
  assert.throws(() => outputPin({ ...info, modifiedMs: undefined } as never, outputDigest))
  assert.throws(() => outputPin(info as never, null))
})

test('(a) HEAD flips strong->"" between persistPart and complete; dated verification + handoff succeed', async () => {
  installHeadStub()
  const journalEtag = { value: '"output"' }
  const stagedRow = () => ({ id: 'row', objectId: 'output', bytes: 1000n, etag: journalEtag.value,
    session: encryptText(JSON.stringify({ id: 'output', upload: 'u', offset: '1000', parts: ['p'] })) })

  stub(prisma.compressionObject, 'findFirst', async () => stagedRow())
  // persistPart already wrote the strong etag; flip now (before verify/complete).
  head.etag = '""'

  const job = jobFixture()
  const ticket = await directTransfer(job, { action: 'verify' })
  assert.ok('url' in ticket && 'lastModified' in ticket, 'dated ticket expected')
  assert.equal(ticket.lastModified, new Date(modifiedMs).toUTCString())
  assert.equal(ticket.sha256, outputDigest)
  assert.equal((ticket as { sizeBytes?: string }).sizeBytes, '1000')
  assert.ok(!('etag' in ticket))
  const url = new URL(ticket.url)
  assert.ok(url.searchParams.get('X-Amz-SignedHeaders')?.includes('if-unmodified-since'))

  // Handoff (complete) under the flipped HEAD still succeeds and stores the dated pin.
  const updates: { where: unknown; data: Record<string, unknown> }[] = []
  stub(prisma.registeredWorker, 'findFirst', async () => ({ compressionGrants: ['image.compress'] }))
  // workerTransaction uses prisma.$transaction; stub it to run in-process.
  stub(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => run({
    $queryRaw: async () => [{ id: 'worker' }],
    registeredWorker: { findFirst: async () => ({ compressionGrants: ['image.compress'] }) },
    compressionJob: { updateMany: async (input: never) => { updates.push(input as never); return { count: 1 } } },
    compressionObject: { updateMany: async () => ({ count: 1 }) },
  }))
  await handoffValidated(job, { sourceDigest, outputDigest, repaired: false, normalized: false, credentialHash: 'cred' })
  const jobUpdate = updates.find(u => (u.data as { status?: string }).status === 'review')
  assert.ok(jobUpdate)
  assert.equal(jobUpdate.data.outputEtag, datedPin)
  assert.equal(jobUpdate.data.workerProof, validationFingerprint({ ...(job as object), partialFrames: null } as never, datedPin))
})

test('(b) flipped HEAD with wrong modified/size/digest still conflicts at verify and handoff', async () => {
  installHeadStub()
  head.etag = '""'
  const stagedRow = () => ({ id: 'row', objectId: 'output', bytes: 1000n, etag: datedPin,
    session: encryptText(JSON.stringify({ id: 'output', upload: 'u', offset: '1000', parts: ['p'] })) })
  stub(prisma.compressionObject, 'findFirst', async () => stagedRow())
  const job = jobFixture()

  head.modifiedMs = modifiedMs + 1000
  await assert.rejects(directTransfer(job, { action: 'verify' }))
  head.modifiedMs = modifiedMs
  head.size = 999
  await assert.rejects(directTransfer(job, { action: 'verify' }))
  head.size = 1000
  await assert.rejects(handoffValidated(job, { sourceDigest, outputDigest: 'c'.repeat(64), repaired: false, normalized: false, credentialHash: 'cred' }))
  // inspectOutput against a stored dated pin rejects a changed generation.
  const stored = jobFixture({ outputEtag: datedPin, outputModifiedAt: new Date(modifiedMs), workerProof: 'proof', status: 'review' })
  head.modifiedMs = modifiedMs + 1000
  await assert.rejects(inspectOutput(stored))
  await assert.rejects(inspectOutputForRead(stored))
  head.modifiedMs = modifiedMs
  assert.equal((await inspectOutputForRead(stored)).size, 1000n)
})

// ---------------------------------------------------------------------------
// (c): worker-side dated ticket verification
// ---------------------------------------------------------------------------
test('(c) worker accepts dated ticket by Last-Modified+size+body hash, rejects wrong hash', async () => {
  const { verifyDirect } = await import('../src/modules/compressor/client-direct.js')
  const body = Buffer.from('compressed-output')
  const digest = createHash('sha256').update(body).digest('hex')
  const lastModified = new Date(modifiedMs).toUTCString()
  const ticket = { url: 'https://storage.example/object?X-Amz-Signature=test&X-Amz-SignedHeaders=host%3Bif-unmodified-since',
    lastModified, sizeBytes: String(body.length), sha256: digest }
  const original = globalThis.fetch
  let served = Buffer.from(body)
  let servedModified = lastModified
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('if-unmodified-since'), lastModified)
    assert.equal(new Headers(init?.headers).get('if-match'), null)
    return new Response(new Uint8Array(served), { headers: { 'last-modified': servedModified, etag: '""' } })
  }) as typeof fetch
  try {
    const verify = () => verifyDirect({ ticket: async () => ticket, digest, signal: new AbortController().signal, timeoutMs: 1000 })
    assert.equal(await verify(), true)
    served = Buffer.from('evil-output-bytes') // same length class, wrong digest
    assert.equal(await verify(), false)
    served = Buffer.from(body)
    servedModified = new Date(modifiedMs + 1000).toUTCString()
    assert.equal(await verify(), false)
    // Strong ticket still works (unchanged path).
    const strong = { url: 'https://storage.example/object?X-Amz-Signature=test&X-Amz-SignedHeaders=host%3Bif-match',
      etag: '"pinned"', sizeBytes: String(body.length), sha256: digest }
    globalThis.fetch = (async () => new Response(new Uint8Array(body), { headers: { etag: '"pinned"' } })) as unknown as typeof fetch
    assert.equal(await verifyDirect({ ticket: async () => strong, digest, signal: new AbortController().signal, timeoutMs: 1000 }), true)
  } finally {
    globalThis.fetch = original
  }
})

// ---------------------------------------------------------------------------
// (d): finishing-failure preservation in endAttempt (publication.ts)
// ---------------------------------------------------------------------------
test('(d) finishing failure preserves objectId+sha; incomplete upload still resets', async () => {
  // Load publication with the real transfer helpers but a stubbed transaction.
  const { endAttempt } = require('../src/modules/compression/publication.js') as typeof import('../src/modules/compression/publication.js')
  const calls: { job?: { where: unknown; data: Record<string, unknown> }; detach?: unknown } = {}
  stub(prisma, '$transaction', async (run: (tx: unknown) => Promise<unknown>) => run({
    $queryRaw: async () => [{ id: 'x' }],
    compressionJob: { updateMany: async (input: { where: unknown; data: Record<string, unknown> }) => { calls.job = input; return { count: 1 } } },
    compressionObject: { updateMany: async (input: unknown) => { calls.detach = input; return { count: 1 } } },
    registeredWorker: { updateMany: async () => ({ count: 1 }) },
  }))
  const base = { id: 'job', userId: 'owner', workerId: 'worker', leaseHash: 'hash', leaseExpiresAt: new Date(Date.now() + 60000),
    status: 'leased', attempt: 2, validationAttempts: 0, objectId: 'output', outputBytes: 1000n, sha256: outputDigest, outputEtag: datedPin }

  // Completed upload (objectId+sha set) failing at DIRECT_STORAGE_UNSUPPORTED:
  // object identity, size and digest survive; no detach; attempt not burned.
  await endAttempt(base as never, { code: 'DIRECT_STORAGE_UNSUPPORTED', outcome: 'fail' })
  assert.ok(calls.job)
  assert.equal(calls.job.data.status, 'queued')
  assert.equal(calls.job.data.attempt, 1)
  assert.equal(calls.job.data.errorCode, 'DIRECT_STORAGE_UNSUPPORTED')
  assert.ok(!('objectId' in calls.job.data), 'objectId must be preserved')
  assert.ok(!('sha256' in calls.job.data), 'sha256 must be preserved')
  assert.ok(!('outputBytes' in calls.job.data), 'outputBytes must be preserved')
  assert.equal(calls.job.data.validationAttempts, 1, 'preservation increments the bounded counter')
  assert.equal(calls.detach, undefined, 'completed object must not be detached/discarded')

  // Incomplete upload (no object declared) still resets + detaches.
  // detach() itself no-ops on a null objectId, so record via a declared
  // object with only some fields set to exercise the non-preserving path.
  calls.job = undefined; calls.detach = undefined
  await endAttempt({ ...base, sha256: null } as never, { code: 'DIRECT_STORAGE_UNSUPPORTED', outcome: 'fail' })
  assert.ok(calls.job)
  const reset = calls.job as unknown as { data: Record<string, unknown> }
  assert.equal(reset.data.status, 'failed')
  assert.equal(reset.data.objectId, null)
  assert.ok(calls.detach !== undefined, 'incomplete upload detaches as before')

  // (I2) Provably finished upload (journal offset == outputBytes) failing
  // with a generic code still preserves; the finishing counter bounds it.
  const finishedRow = (offset: string) => ({ id: 'row', objectId: 'output', bytes: 1000n, etag: datedPin,
    session: encryptText(JSON.stringify({ id: 'output', upload: 'u', offset, parts: ['p'] })) })
  stub(prisma.compressionObject, 'findFirst', async () => finishedRow('1000'))
  calls.job = undefined; calls.detach = undefined
  await endAttempt(base as never, { code: 'WORKER_FAILED', outcome: 'retry' })
  const finished = calls.job as unknown as { data: Record<string, unknown> }
  assert.ok(finished)
  assert.equal(finished.data.status, 'queued')
  assert.equal(finished.data.attempt, 1)
  assert.equal(finished.data.validationAttempts, 1)
  assert.equal(finished.data.errorCode, 'WORKER_FAILED')
  assert.ok(!('objectId' in finished.data), 'finished upload keeps objectId')
  assert.ok(!('sha256' in finished.data), 'finished upload keeps sha256')
  assert.equal(calls.detach, undefined, 'finished upload must not detach')

  // At the validationAttempts cap, even a finished upload resets+detaches.
  calls.job = undefined; calls.detach = undefined
  await endAttempt({ ...base, validationAttempts: 3 } as never, { code: 'WORKER_FAILED', outcome: 'retry' })
  const capped = calls.job as unknown as { data: Record<string, unknown> }
  assert.ok(capped)
  assert.equal(capped.data.status, 'queued', 'retry outcome still requeues within attempt budget')
  assert.equal(capped.data.objectId, null, 'capped preservation resets objectId')
  assert.equal(capped.data.validationAttempts, 0, 'resetAttempt zeroes the counter')
  assert.ok(calls.detach !== undefined, 'capped preservation detaches')

  // Unfinished offset with WORKER_FAILED still resets (no preservation).
  stub(prisma.compressionObject, 'findFirst', async () => finishedRow('500'))
  calls.job = undefined; calls.detach = undefined
  await endAttempt(base as never, { code: 'WORKER_FAILED', outcome: 'retry' })
  const unfinished = calls.job as unknown as { data: Record<string, unknown> }
  assert.ok(unfinished)
  assert.equal(unfinished.data.objectId, null, 'unfinished upload resets')
  assert.ok(calls.detach !== undefined, 'unfinished upload detaches')
  void sourceVersion
  void GetObjectCommand
})
