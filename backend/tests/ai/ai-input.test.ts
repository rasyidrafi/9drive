import { afterEach, beforeAll, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { faceGrant } from './face-fixture.js'
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { Request, Response as ExpressResponse } from 'express'
import sharp from 'sharp'
import { installPeopleEngineDispatch } from './people-engine-dispatch-fixture.js'

// Isolated fixtures only: env is set before any app module is required,
// Prisma and the S3 provider are stubbed. AI production is in memory.

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

beforeEach(async () => { await installPeopleEngineDispatch() })
const { prisma } = require('../../src/config/prisma.js')
Reflect.set(prisma.workerPolicy, 'findUnique', async () => null)
const { encryptText } = require('../../src/utils/crypto.js')
const { inputRouter } = require('../../src/modules/ai/input.routes.js')
const { MAX_PREVIEW_BYTES } = require('../../src/modules/ai/input-rendition.js')
const { findProfile, loadProfileCatalog } = require('../../src/modules/ai/profile-catalog.js')
beforeAll(loadProfileCatalog)
const { resultSourceVersion } = require('../../src/modules/ai/result-source.js')
const { issueToken, tokenHash } = require('../../src/modules/ai/worker-auth.js')

const encrypted = encryptText('fixture')
const OWNER_ID = '11111111-1111-4111-8111-111111111111'
const WORKER_ID = '22222222-2222-4222-8222-222222222222'
const FILE_ID = '33333333-3333-4333-8333-333333333333'
const JOB_ID = '44444444-4444-4444-8444-444444444444'
const ACCOUNT_ID = '55555555-5555-4555-8555-555555555555'
const SESSION_TOKEN = issueToken()
const SESSION_HASH = tokenHash(SESSION_TOKEN)
const LEASE_TOKEN = issueToken()
const LEASE_HASH = tokenHash(LEASE_TOKEN)

function makeConnectedAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: ACCOUNT_ID, userId: OWNER_ID, providerConfigId: 'config', provider: 's3',
    providerAccountId: 'provider-account', email: 'owner@example.test', displayName: null,
    avatarUrl: null, accessTokenEncrypted: encrypted, refreshTokenEncrypted: encrypted,
    tokenExpiresAt: new Date(Date.now() + 3_600_000), scopes: [], status: 'connected',
    lastError: null, createdAt: new Date(), updatedAt: new Date(), ...overrides,
  }
}

const DEFAULT_UPDATED_AT = new Date('2025-01-01T00:00:00.000Z')
function makeFile(overrides: Record<string, unknown> = {}) {
  return {
    id: FILE_ID, userId: OWNER_ID, connectedAccountId: ACCOUNT_ID, folderId: null,
    provider: 's3', providerFileId: 'provider-file-1', name: 'fixture-secret-name.png',
    mimeType: 'image/png', sizeBytes: 10n, checksum: null, compressedVersion: null, status: 'active',
    starred: false, capturedAt: null, galleryAt: new Date(), mediaIndexedAt: null,
    createdAt: new Date(), updatedAt: new Date(DEFAULT_UPDATED_AT), deletedAt: null,
    connectedAccount: makeConnectedAccount(), ...overrides,
  }
}

function makeJob(overrides: Record<string, unknown> = {}) {
  return {
    id: JOB_ID, userId: OWNER_ID, fileId: FILE_ID, task: 'image.classification',
    modelId: 'model-a', modelRevision: 'rev-1', executionModelId: 'model-a', executionModelRevision: 'rev-1',
    status: 'leased', priority: 10, attempt: 1,
    availableAt: new Date(), workerId: WORKER_ID, leaseHash: LEASE_HASH,
    leaseExpiresAt: new Date(Date.now() + 120_000), completedAt: null, errorCode: null,
    profileId: null, scopeEpoch: null, createdAt: new Date(), updatedAt: new Date(), ...overrides,
  }
}

function makeWorkerRow(overrides: Record<string, unknown> = {}) {
  return {
    ...makeWorkerFields(overrides),
    user: { status: 'active', role: 'admin' },
  }
}

function makeWorkerFields(overrides: Record<string, unknown> = {}) {
  const { user: _user, ...fields } = overrides as { user?: unknown }
  return {
    id: WORKER_ID, userId: OWNER_ID, name: 'fixture', grants: [{ task: 'image.classification', modelId: 'model-a', modelRevision: 'rev-1' }],
    maxConcurrency: 1, status: 'active', enrollmentHash: null, enrollmentExpiresAt: null,
    credentialHash: tokenHash(issueToken()), sessionHash: SESSION_HASH,
    sessionExpiresAt: new Date(Date.now() + 900_000), lastSeenAt: null,
    createdAt: new Date(), updatedAt: new Date(), ...fields,
  }
}

function makeContext(overrides: { job?: any; file?: any; worker?: any } = {}) {
  const workerRow = 'worker' in overrides ? overrides.worker : makeWorkerRow()
  const file = 'file' in overrides ? overrides.file : makeFile()
  const profile = overrides.job?.task === 'face.analysis' ? findProfile(overrides.job) : undefined
  return {
    ...makeJob({ sourceVersion: resultSourceVersion(file),
      ...(profile && { profileId: profile.id, scopeEpoch: 0 }), ...overrides.job }),
    file,
    worker: workerRow,
  }
}

// Serve the given context sequence from `prisma.aiJob.findFirst`; a live
// worker session from `prisma.registeredWorker.findFirst` (mirrors worker-auth).
function stubDatabase(sequenceRows: any[], scopeEpoch = 0) {
  let load = 0
  const previews = new Map<string, any>()
  const findFirst = async ({ where }: any) => previews.get(where.digest) ?? null
  Reflect.set(prisma.aiCanonicalPreview, 'findFirst', findFirst)
  Reflect.set(prisma, '$transaction', async (run: any) => run({
    $queryRaw: async (sql: TemplateStringsArray) => sql.join('').includes('SUM(c.size_bytes)') ? [{ bytes: 0n }] : [{ id: JOB_ID }],
    $executeRaw: async () => 0,
    file: { findFirst: async () => sequenceRows[0].file },
    aiJob: { updateMany: (...args: any[]) => Reflect.apply(prisma.aiJob.updateMany, prisma.aiJob, args) },
    aiCanonicalPreview: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({ data }: any) => { for (const item of data) previews.set(item.digest, item) },
    },
  }))
  Reflect.set(prisma.aiJob, 'updateMany', async () => ({ count: 1 }))
  Reflect.set(prisma.aiOwnerProfile, 'findFirst', async ({ where }: any) => where.scopeEpoch === scopeEpoch ? { profileId: where.profileId } : null)
  Reflect.set(prisma.aiJob, 'findFirst', async ({ where }: any) => {
    load += 1
    if (where.id !== JOB_ID) return null
    return sequenceRows[Math.min(load - 1, sequenceRows.length - 1)]
  })
  Reflect.set(prisma.registeredWorker, 'findFirst', async () => makeWorkerRow())
  Reflect.set(prisma.file, 'findFirst', async ({ where }: any) => {
    assert.equal(where.userId, OWNER_ID)
    assert.equal(where.status, 'active')
    const file = sequenceRows[0]?.file
    return where.id === FILE_ID && file?.userId === where.userId && file.status === 'active' && file.deletedAt === null ? file : null
  })
  return () => load
}

function stubS3(source: () => Buffer) {
  return spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    const bytes = source()
    if (command instanceof HeadObjectCommand) return {
      $metadata: { httpStatusCode: 200 }, ETag: '"fixture-etag"', ContentLength: bytes.length,
    }
    assert.ok(command instanceof GetObjectCommand)
    return { $metadata: { httpStatusCode: 200 }, Body: Uint8Array.from(bytes) }
  })
}

async function sourcePng(width = 800, height = 400) {
  return sharp({ create: { width, height, channels: 3, background: 'red' } })
    .withExif({ IFD2: { DateTimeOriginal: '2024:01:01 00:00:00' } }).png().toBuffer()
}

// Runs the real router in memory (session auth through worker-auth, like media.test.ts).
function get(options: {
  id?: string
  leaseToken?: string | null
  sessionToken?: string | null
  query?: string
  onClose?: (res: any) => void
} = {}) {
  const id = options.id ?? JOB_ID
  const headers: Record<string, string | undefined> = {
    'x-ai-schema-version': '4',
    authorization: `Bearer ${options.sessionToken === null ? 'invalid' : options.sessionToken ?? SESSION_TOKEN}`,
  }
  if (options.leaseToken !== null) headers['x-worker-lease'] = options.leaseToken ?? LEASE_TOKEN
  return new Promise<any>((resolve, reject) => {
    const closeListeners: Array<() => void> = []
    const res: any = {
      statusCode: 200, headers: {} as Record<string, string>, destroyed: false, headersSent: false,
      status(code: number) { this.statusCode = code; return this },
      set(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this },
      setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this },
      vary() { return this },
      type(value: string) { this.headers['content-type'] = value; return this },
      once(event: string, listener: () => void) { if (event === 'close') closeListeners.push(listener); return this },
      off(event: string, listener: () => void) {
        if (event === 'close') { const i = closeListeners.indexOf(listener); if (i >= 0) closeListeners.splice(i, 1) }
        return this
      },
      removeListener(event: string, listener: () => void) { return this.off(event, listener) },
      json(body: unknown) { this.headersSent = true; this.body = body; resolve({ status: this.statusCode, headers: this.headers, body, res: this }); return this },
      send(body: unknown) { this.headersSent = true; this.body = body; resolve({ status: this.statusCode, headers: this.headers, body, res: this }); return this },
      _emitClose() { this.destroyed = true; for (const l of [...closeListeners]) l() },
    }
    options.onClose?.(res)
    const req: any = {
      method: 'GET', url: `/jobs/${id}/input${options.query ?? ''}`, params: { id }, headers,
      headersDistinct: { authorization: [headers.authorization], ...(headers['x-worker-lease'] && { 'x-worker-lease': [headers['x-worker-lease']] }) },
      header(name: string) { return headers[name.toLowerCase()] },
      get(name: string) { return headers[name.toLowerCase()] },
    }
    inputRouter(req as unknown as Request, res as unknown as ExpressResponse, (error: any) => {
      // Express forwards thrown middleware/handler errors to errorMiddleware;
      // surface them here as the response they would produce.
      if (error) resolve({ status: error.status ?? 500, headers: res.headers, body: { code: error.code ?? 'INTERNAL_SERVER_ERROR', message: error.message }, res })
      else reject(new Error('route finished without a response'))
    })
  })
}

const NOT_FOUND = { code: 'AI_INPUT_NOT_FOUND', message: 'Input not found.' }

test('serves a bounded private 384px WebP via the real thumbnail pipeline, stripping metadata', async () => {
  const source = await sourcePng()
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  const loads = stubDatabase([makeContext({ file })])
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  stubS3(() => source)
  const result = await get({ query: '?rendition=preview-1536&width=99999' })
  assert.equal(result.status, 200)
  assert.equal(result.headers['content-type'], 'image/webp')
  assert.equal(result.headers['cache-control'], 'private, no-store')
  assert.equal(result.headers['x-content-type-options'], 'nosniff')
  assert.equal(result.headers.vary, 'Authorization, X-Worker-Lease')
  const metadata = await sharp(result.body).metadata()
  assert.deepEqual([metadata.format, metadata.width, metadata.height], ['webp', 384, 192])
  assert.equal(metadata.exif, undefined)
  assert.equal(metadata.xmp, undefined)
  assert.ok(!String(result.body).includes('fixture-secret-name'))
  assert.ok(!String(result.body).includes('provider-file-1'))
  assert.ok(loads() >= 2, 'lease checked before and after production')
})

test('animated WebP binds ordered static frames to the current lease and rejects a changed manifest', async () => {
  const pixels = Buffer.concat([40, 140, 210].map(level => Buffer.alloc(64 * 64 * 3, level)))
  const source = await sharp(pixels, { raw: { width: 64, height: 192, pageHeight: 64, channels: 3 } })
    .webp({ lossless: true, delay: [100, 100, 100] }).toBuffer()
  stubDatabase([makeContext({ file: makeFile({ mimeType: 'image/webp', sizeBytes: BigInt(source.length) }) })])
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  stubS3(() => source)
  const bind = mock(async (_arg: any) => ({ count: 1 }))
  Reflect.set(prisma.aiJob, 'updateMany', bind)
  const response = await get()
  assert.equal(response.status, 200)
  const frames = response.body.frames.map((encoded: string) => Buffer.from(encoded, 'base64'))
  assert.equal(frames.length, 3)
  const { where, data } = bind.mock.calls[0][0]
  assert.equal(where.leaseHash, LEASE_HASH)
  assert.deepEqual(data.frameDigests, frames.map((encoded: Buffer, i: number) => ({
    digest: require('../../src/modules/ai/input-rendition.js').frameDigest(encoded),
    timestampMs: [0, 100, 200][i],
  })))
  for (const frame of frames) assert.equal((await sharp(frame).metadata()).pages ?? 1, 1)
  Reflect.set(prisma.aiJob, 'updateMany', async () => ({ count: 0 }))
  assert.equal((await get()).status, 404)
})

test('disconnect and reconnect during manifest commit shares the pending result', async () => {
  const { coalesceFlight } = await import('../../src/modules/ai/canvas-flight.js')
  const controller = new AbortController()
  const pending = Promise.withResolvers<void>()
  const committing = Promise.withResolvers<void>()
  let renders = 0
  const produce = async (signal: AbortSignal, beginCommit: () => void) => {
    renders++
    beginCommit()
    committing.resolve()
    await pending.promise
    signal.throwIfAborted()
    return 'bound canvas'
  }
  const flight = { map: new Map(), key: 'lease', limit: 1, produce }
  const first = coalesceFlight({ ...flight, callerSignal: controller.signal })
  await committing.promise
  controller.abort()
  await assert.rejects(first)
  const reconnected = coalesceFlight(flight)
  pending.resolve()
  assert.equal(await reconnected, 'bound canvas')
  assert.equal(renders, 1)
})

test('adaptive face input binds all short displays and replays the same bytes after eviction', async () => {
  const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
  const { faceResponseBytes } = await import('../../src/modules/ai/frame-wire.js')
  const grant = faceGrant
  const pixels = Buffer.concat(Array.from({ length: 12 }, (_, index) => Buffer.alloc(64 * 64 * 3, 10 + 20 * index)))
  const source = await sharp(pixels, { raw: { width: 64, height: 64 * 12, pageHeight: 64, channels: 3 } })
    .webp({ lossless: true, delay: Array(12).fill(100) }).toBuffer()
  const context = makeContext({
    file: makeFile({ mimeType: 'image/webp', sizeBytes: BigInt(source.length), uploadedAt: DEFAULT_UPDATED_AT }),
    job: { ...grant, executionModelId: grant.modelId, executionModelRevision: grant.modelRevision, scopeEpoch: 1 },
    worker: makeWorkerRow({ grants: [grant] }),
  })
  stubDatabase([context], 1)
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  const provider = stubS3(() => source)
  const reads = () => provider.mock.calls.filter(([command]) => command instanceof GetObjectCommand).length
  const bind = mock(async (_arg: any) => ({ count: 1 }))
  Reflect.set(prisma.aiJob, 'updateMany', bind)
  const response = await get({ query: '?maxFrames=1' })
  assert.equal(response.status, 200)
  const frames: Buffer[] = response.body.frames.map((encoded: string) => Buffer.from(encoded, 'base64'))
  assert.equal(frames.length, 12)
  assert.equal(faceResponseBytes(frames), Buffer.byteLength(JSON.stringify(response.body)))
  const frameDigests = frames.map((bytes, i) => ({ digest: frameDigest(bytes), timestampMs: 100 * i }))
  assert.deepEqual(bind.mock.calls[0][0].data.frameDigests, frameDigests)
  Object.assign(context, { frameDigests })
  const before = reads()
  assert.deepEqual((await get()).body, response.body)
  assert.equal(reads(), before)
  stubDatabase([context], 1)
  assert.deepEqual((await get()).body, response.body)
  assert.ok(reads() > before)
  const afterReplay = reads()
  context.worker.managedKey = 'cloud'
  assert.equal((await get()).status, 404)
  assert.equal(reads(), afterReplay)
})

test('OCR and face leases get detailed previews without upscaling or writing file metadata', async () => {
  let source = await sourcePng(2000, 1000)
  assert.ok((await sharp(source).metadata()).exif, 'source should include EXIF')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  const provider = stubS3(() => source)
  const writeFile = mock(async () => ({ count: 1 }))
  const original = prisma.file.updateMany
  Reflect.set(prisma.file, 'updateMany', writeFile)
  onTestFinished(() => Reflect.set(prisma.file, 'updateMany', original))
  for (const task of ['image.ocr', 'face.analysis']) {
    const grant = task === 'face.analysis' ? faceGrant : { task, modelId: 'model-a', modelRevision: 'rev-1' }
    const worker = makeWorkerRow({ grants: [grant] })
    const job = { ...grant, executionModelId: grant.modelId, executionModelRevision: grant.modelRevision }
    const context = makeContext({ file: makeFile({ sizeBytes: BigInt(source.length) }), job, worker })
    const loads = stubDatabase([context])
    const result = await get({ query: '?rendition=preview-384' })
    assert.equal(result.status, 200, task)
    assert.equal(result.headers['cache-control'], 'private, no-store')
    const { format, width, height, exif, xmp, icc } = await sharp(result.body).metadata()
    assert.deepEqual([format, width, height], ['webp', 1536, 768])
    assert.deepEqual([exif, xmp, icc], [undefined, undefined, undefined])
    assert.ok(loads() >= 2)
    if (task === 'face.analysis') {
      const { frameDigest } = await import('../../src/modules/ai/input-rendition.js')
      Object.assign(context, { frameDigests: [{ digest: frameDigest(result.body), timestampMs: 0 }] })
      const reads = () => provider.mock.calls.filter((call: any) => call[0] instanceof GetObjectCommand).length
      const before = reads()
      const repeated = await get()
      assert.equal(repeated.status, 200)
      assert.deepEqual(repeated.body, result.body)
      assert.equal(reads(), before, 'a valid bound frame must not be rendered again')
    }
  }
  source = await sourcePng(80, 40)
  stubDatabase([makeContext({ file: makeFile({ sizeBytes: BigInt(source.length) }) })])
  const result = await get()
  assert.equal(result.status, 200)
  const { width, height } = await sharp(result.body).metadata()
  assert.deepEqual([width, height], [80, 40])
  assert.equal(writeFile.mock.calls.length, 0)
})

test('missing, malformed or wrong lease and unknown job fail uniformly as 404', async () => {
  const source = await sourcePng()
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  stubDatabase([makeContext({ file })])
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  stubS3(() => source)
  for (const options of [
    { leaseToken: null },
    { leaseToken: '' },
    { leaseToken: 'wrong-token-wrong-token-wrong' },
    { id: '55555555-5555-4555-8555-555555555556' },
    { id: 'not-a-uuid' },
  ] as const) {
    const result = await get(options as any)
    assert.equal(result.status, 404, JSON.stringify(options))
    assert.deepEqual(result.body, NOT_FOUND, JSON.stringify(options))
  }
  // No/invalid session is rejected by requireWorker before any lease check.
  const unauthenticated = await get({ sessionToken: null })
  assert.equal(unauthenticated.status, 401)
})

test('rejects every stale or cross-owner state before production', async () => {
  const source = await sourcePng()
  let providerCalls = 0
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
    providerCalls += 1
    return { Body: { transformToWebStream: () => new Response(Uint8Array.from(source)).body } }
  })
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  const cases: Array<{ name: string; context: any; sessionWorker?: any }> = [
    { name: 'job not leased', context: makeContext({ file, job: { status: 'queued' } }) },
    { name: 'expired lease', context: makeContext({ file, job: { leaseExpiresAt: new Date(Date.now() - 1_000) } }) },
    { name: 'wrong task', context: makeContext({ file, job: { task: 'other.task' } }) },
    { name: 'ungranted task', context: makeContext({ file, job: { task: 'face.analysis' } }) },
    { name: 'leased to another worker', context: makeContext({ file, job: { workerId: '66666666-6666-4666-8666-666666666666' } }) },
    { name: 'lease hash mismatch', context: makeContext({ file, job: { leaseHash: tokenHash('other-token') } }) },
    { name: 'another owner file', context: makeContext({ file: makeFile({ userId: '77777777-7777-4777-8777-777777777777', sizeBytes: BigInt(source.length) }) }) },
    { name: 'another owner job', context: makeContext({ file, job: { userId: '77777777-7777-4777-8777-777777777777' } }) },
    { name: 'inactive file', context: makeContext({ file: makeFile({ status: 'deleted', sizeBytes: BigInt(source.length) }) }) },
    { name: 'non-image file', context: makeContext({ file: makeFile({ mimeType: 'application/pdf', sizeBytes: BigInt(source.length) }) }) },
    { name: 'video file', context: makeContext({ file: makeFile({ mimeType: 'video/mp4', sizeBytes: BigInt(source.length) }) }) },
    { name: 'paused worker', context: makeContext({ file, worker: makeWorkerRow({ status: 'paused' }) }) },
    { name: 'revoked worker', context: makeContext({ file, worker: makeWorkerRow({ status: 'revoked' }) }) },
    { name: 'cross-paired grants', context: makeContext({ file, worker: makeWorkerRow({ grants: [
      { task: 'image.classification', modelId: 'model-b', modelRevision: 'rev-1' },
      { task: 'image.classification', modelId: 'model-a', modelRevision: 'rev-2' },
    ] }) }) },
    { name: 'profile mismatch', context: makeContext({ file, job: { executionModelId: 'MODEL-A' } }) },
    { name: 'missing binding', context: makeContext({ file, job: { executionModelId: null, executionModelRevision: null } }) },
    // Bound execution profile: only the bound worker may fetch input. A
    // worker matching the queue key (or merely the task) is refused.
    { name: 'execution-bound to another model', context: makeContext({ file, job: { modelId: '', modelRevision: '', executionModelId: 'model-b', executionModelRevision: 'rev-2' } }) },
    { name: 'inactive owner', context: makeContext({ file, worker: { ...makeWorkerFields(), user: { status: 'disabled', role: 'admin' } } }) },
    { name: 'non-admin owner', context: makeContext({ file, worker: { ...makeWorkerFields(), user: { status: 'active', role: 'user' } } }) },
    { name: 'missing worker row', context: makeContext({ file, worker: null }) },
    { name: 'expired worker session', context: makeContext({ file, worker: makeWorkerRow({ sessionExpiresAt: new Date(Date.now() - 1_000) }) }) },
    { name: 'replaced worker session', context: makeContext({ file, worker: makeWorkerRow({ sessionHash: tokenHash(issueToken()) }) }) },
  ]
  for (const { name, context } of cases) {
    providerCalls = 0
    stubDatabase([context])
    const result = await get()
    assert.equal(result.status, 404, name)
    assert.deepEqual(result.body, NOT_FOUND, name)
    assert.equal(providerCalls, 0, `${name}: provider must not be touched before authorization`)
  }
})

test('re-checks after production: changes during production fail closed', async () => {
  const source = await sourcePng()
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  stubS3(() => source)
  const file = makeFile({ sizeBytes: BigInt(source.length) })
  const before = makeContext({ file })
  const scenarios: Array<{ name: string; after: any }> = [
    { name: 'worker revoked', after: makeContext({ file, worker: makeWorkerRow({ status: 'revoked' }) }) },
    { name: 'worker paused', after: makeContext({ file, worker: makeWorkerRow({ status: 'paused' }) }) },
    { name: 'owner deactivated', after: makeContext({ file, worker: { ...makeWorkerFields(), user: { status: 'disabled', role: 'admin' } } }) },
    { name: 'lease expired', after: makeContext({ file, job: { leaseExpiresAt: new Date(Date.now() - 1_000) } }) },
    { name: 'lease released', after: makeContext({ file, job: { status: 'queued', workerId: null, leaseHash: null, leaseExpiresAt: null } }) },
    { name: 'job completed', after: makeContext({ file, job: { status: 'completed' } }) },
    { name: 'file deleted', after: makeContext({ file: { ...file, status: 'deleted' } }) },
    { name: 'file replaced', after: makeContext({ file: { ...file, providerFileId: 'provider-file-2' } }) },
    { name: 'checksum changed', after: makeContext({ file: { ...file, checksum: 'replacement' } }) },
    { name: 'compressed version changed', after: makeContext({ file: { ...file, compressedVersion: 'replacement' } }) },
    { name: 'task changed despite a matching grant', after: makeContext({ file,
      job: { task: 'image.ocr' }, worker: makeWorkerRow({ grants: [{ task: 'image.ocr', modelId: 'model-a', modelRevision: 'rev-1' }] }),
    }) },
    { name: 'session replaced', after: makeContext({ file, worker: makeWorkerRow({ sessionHash: tokenHash(issueToken()) }) }) },
    { name: 'context gone', after: null },
  ]
  for (const { name, after } of scenarios) {
    const loads = stubDatabase([before, after])
    const result = await get()
    assert.equal(result.status, 404, name)
    assert.deepEqual(result.body, NOT_FOUND, name)
    assert.ok(loads() >= 2, name)
  }
  stubDatabase([before, makeContext({ file: { ...file, name: 'renamed.png', updatedAt: new Date('2025-01-01T00:00:01.000Z') } })])
  assert.equal((await get()).status, 200, 'rename and timestamp changes do not change content')
})

test('a profile epoch change blocks Face input before provider access', async () => {
  const file = makeFile()
  const worker = makeWorkerRow({ grants: [faceGrant] })
  const job = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision, scopeEpoch: 1 }
  stubDatabase([makeContext({ file, job, worker })])
  const provider = spyOn(S3Client.prototype, 'send').mockImplementation(async () => { throw new Error('unexpected provider request') })
  assert.equal((await get()).status, 404)
  assert.equal(provider.mock.calls.length, 0)
})

test('client disconnect during production sends nothing', async () => {
  const source = await sourcePng()
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  stubDatabase([makeContext({ file: makeFile({ sizeBytes: BigInt(source.length) }) })])
  let releaseSend!: () => void
  const gate = new Promise<void>((r) => { releaseSend = r })
  let startSend!: () => void
  const started = new Promise<void>((r) => { startSend = r })
  let providerSignal: AbortSignal | undefined
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown, options?: unknown) => {
    if (command instanceof HeadObjectCommand) return {
      $metadata: { httpStatusCode: 200 }, ETag: '"fixture-etag"', ContentLength: source.length,
    }
    assert.ok(command instanceof GetObjectCommand)
    assert.ok(options && typeof options === 'object' && 'abortSignal' in options)
    assert.ok(options.abortSignal instanceof AbortSignal)
    providerSignal = options.abortSignal
    startSend()
    await gate
    return { $metadata: { httpStatusCode: 200 }, Body: Uint8Array.from(source) }
  })
  let resRef: any
  const pending = get({ onClose: (res) => { resRef = res } })
  await started
  assert.ok(resRef)
  resRef._emitClose()
  assert.equal(providerSignal?.aborted, true)
  releaseSend()
  const outcome = await Promise.race([
    pending.then((v) => ({ sent: true, v })),
    new Promise((r) => setTimeout(() => r({ sent: false }), 200)),
  ]) as any
  assert.equal(outcome.sent, false)
  assert.equal(resRef.headersSent, false)
})

test('byte cap is enforced before provider access and when the provider ignores Range', async () => {
  const limit = 16 * 1024 * 1024
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  const payload = Buffer.alloc(limit + 1)
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    if (command instanceof HeadObjectCommand) return {
      $metadata: { httpStatusCode: 200 }, ETag: '"fixture-etag"', ContentLength: 1,
    }
    assert.ok(command instanceof GetObjectCommand)
    return { $metadata: { httpStatusCode: 200 }, Body: Uint8Array.from(payload) }
  })
  const task = 'image.ocr'
  const worker = makeWorkerRow({ grants: [{ task, modelId: 'model-a', modelRevision: 'rev-1' }] })
  const context = (sizeBytes: bigint) => makeContext({ file: makeFile({ sizeBytes }), job: { task }, worker })
  stubDatabase([context(BigInt(payload.length))])
  assert.equal((await get()).status, 413)
  assert.equal(send.mock.calls.length, 0)
  stubDatabase([context(1n)])
  const result = await get()
  assert.equal(result.status, 502)
  assert.equal(result.body.code, 'THUMBNAIL_UNAVAILABLE')
  assert.equal(send.mock.calls.length, 2)
})

test('bounded output: oversized producer results are rejected, never served', async () => {
  const source = await sharp(randomBytes(1536 * 1536 * 4), { raw: { width: 1536, height: 1536, channels: 4 } }).png().toBuffer()
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted, region: 'us-east-1', bucket: 'fixture',
  }))
  const task = 'image.ocr'
  stubDatabase([makeContext({ file: makeFile({ sizeBytes: BigInt(source.length) }), job: { task },
    worker: makeWorkerRow({ grants: [{ task, modelId: 'model-a', modelRevision: 'rev-1' }] }),
  })])
  assert.equal(MAX_PREVIEW_BYTES, 2 * 1024 * 1024)
  stubS3(() => source)
  const result = await get()
  assert.equal(result.status, 502)
  assert.equal(result.body.code, 'THUMBNAIL_UNAVAILABLE')
})

afterEach(() => { mock.restore() })
