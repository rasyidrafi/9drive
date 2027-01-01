import { beforeAll, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import { file as makeFile, DIGEST, signal } from './receipt-preview-fixture.js'
import { faceGrant } from './face-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  VIDEO_FACE_ANALYSIS_ENABLED: 'true',
})
const { signArtifactGet: realSignArtifactGet, verifyArtifactHead: realVerifyArtifactHead, artifactNeedsRepair } = await import('../../src/modules/s3/direct-artifact.js')
type Frame = { key: string; bytes: number; digest: string; mime: 'image/webp'; timestampMs: number }
const frame = (timestampMs = 0): Frame => ({ key: `.9drive-private/processing/11111111-1111-4111-8111-111111111111/frame-0.webp/${DIGEST}`, bytes: 42, digest: DIGEST, mime: 'image/webp', timestampMs })
let frames: Frame[] = [frame()]
let renderCalls = 0, heads = 0, signs = 0
let activeHeads = 0, maxConcurrentHeads = 0
let onRender: (() => void | Promise<void>) | undefined, onSign: (() => void) | undefined
let headHook: (() => void | Promise<void>) | undefined
let renderSignal: AbortSignal | undefined
let useRealArtifact = false
let proofs: Array<string | null> = ['proof']
let failHead = false, failRender = false
let signedExpiry: Date | null | undefined
let cachedFrame: Frame | null = null
let published: any
let renderOptions: any
let onBind: (() => void | Promise<void>) | undefined
mock.module('../../src/modules/ai/still-preview.js', () => ({ createVisualFrames: async (options: { authorize: () => Promise<boolean>; signal: AbortSignal }) => {
  renderOptions = options
  renderSignal = options.signal
  renderCalls++
  if (!await options.authorize()) throw new Error('access revoked')
  await onRender?.()
  if (failRender) throw new Error('offline')
  return frames
} }))
mock.module('../../src/modules/s3/direct-artifact.js', () => ({
  artifactNeedsRepair,
  verifyArtifactHead: async (...args: Parameters<typeof realVerifyArtifactHead>) => {
    heads++; activeHeads++; maxConcurrentHeads = Math.max(maxConcurrentHeads, activeHeads)
    try {
      await headHook?.()
      if (failHead) throw new Error('invalid head')
      if (args[1].key === 'obsolete') throw new HttpError(409, 'ARTIFACT_STALE', 'Changed generation')
      if (useRealArtifact) return await realVerifyArtifactHead(...args)
    } finally { activeHeads-- }
  },
  signArtifactGet: async (...args: Parameters<typeof realSignArtifactGet>) => {
    signs++; signedExpiry = args[1].expiresAt; onSign?.()
    return useRealArtifact ? await realSignArtifactGet(...args) : 'https://storage.example/signed'
  },
}))
mock.module('../../src/modules/ai/preview-proof.js', () => ({ captureProviderProof: async () => proofs.length > 1 ? proofs.shift() : proofs[0] }))
mock.module('../../src/modules/ai/canonical-preview.js', () => ({
  getPublishedCanonicalPreview: async () => cachedFrame,
  putCanonicalPreviews: async (_db: unknown, options: any) => {
    const bound = await options.bind(prisma)
    if (bound) published = options
    return bound
  },
}))
let cachedProof = 'ready-source'
mock.module('../../src/modules/ai/prepared-input-source.js', () => ({ preparedSourceProof: async () => cachedProof }))
mock.module('../../src/modules/verification/restrictions.js', () => ({ isPreviewPending: async () => false, assertOriginalPreviewAllowed: async () => {} }))
const { HttpError } = await import('../../src/utils/http-error.js')
const { prisma } = await import('../../src/config/prisma.js')
const { resultSourceVersion } = await import('../../src/modules/ai/result-source.js')
const { leasedArtifact } = await import('../../src/modules/ai/input-service.js')
const { loadProfileCatalog, findProfile } = await import('../../src/modules/ai/profile-catalog.js')
beforeAll(loadProfileCatalog)

const worker = () => ({ id: 'worker', userId: 'owner', status: 'active', managedKey: null,
  processingGrants: null, compressionGrants: null, sessionHash: 'session', sessionExpiresAt: new Date(Date.now() + 60_000),
  grants: [{ task: 'image.ocr', modelId: 'model', modelRevision: 'rev' }], user: { status: 'active', role: 'admin' } })
function context(overrides: { job?: Record<string, unknown>; file?: ReturnType<typeof makeFile>; worker?: ReturnType<typeof worker> | null } = {}) {
  const file = overrides.file ?? makeFile()
  return { id: 'job', userId: 'owner', fileId: file.id, task: 'image.ocr', modelId: 'model', modelRevision: 'rev',
    executionModelId: 'model', executionModelRevision: 'rev', profileId: null, scopeEpoch: null,
    sourceVersion: resultSourceVersion(file), status: 'leased', automaticRevoked: false, workerId: 'worker',
    leaseHash: 'lease', leaseExpiresAt: new Date(Date.now() + 60_000), attempt: 1, frameDigests: null,
    ...overrides.job, file, worker: overrides.worker === undefined ? worker() : overrides.worker }
}
type TestRow = Omit<ReturnType<typeof context>, 'frameDigests'> & { frameDigests?: unknown }
let row: TestRow | null
let updates: any[]
let loads: number
let bindingCount = 1
function request() { return { worker: worker() as never, id: 'job', leaseHash: 'lease', signal: signal() } }
beforeEach(() => {
  cachedFrame = null
  cachedProof = 'ready-source'
  renderOptions = undefined
  frames = [frame()]; renderCalls = heads = signs = loads = 0; updates = []; bindingCount = 1
  activeHeads = maxConcurrentHeads = 0; headHook = undefined; onBind = undefined
  signedExpiry = undefined; published = undefined; renderSignal = undefined; useRealArtifact = false; proofs = ['proof']; onRender = onSign = undefined; failHead = failRender = false
  row = context()
  Reflect.set(prisma.aiJob, 'findFirst', async () => { loads++; return row })
  Reflect.set(prisma.aiJob, 'updateMany', async (args: any) => {
    updates.push(args)
    if (args?.data?.frameDigests === undefined) return { count: bindingCount }
    await onBind?.()
    if (bindingCount === 0) return { count: 0 }
    const next = args.data.frameDigests
    const current = row?.frameDigests
    if (current != null && JSON.stringify(current) !== JSON.stringify(next)) return { count: 0 }
    if (row) row = { ...row, frameDigests: next }
    return { count: 1 }
  })
  Reflect.set(prisma.mediaJob, 'findFirst', async () => null)
  Reflect.set(prisma.aiOwnerProfile, 'findFirst', async () => ({ profileId: 'profile' }))
})

test('returns presigned HTTPS receipt references and binds the live lease, not preview bytes', async () => {
  const expiresAt = row!.leaseExpiresAt
  const result = await leasedArtifact(request())
  expect(result).toEqual({ frames: [{ url: 'https://storage.example/signed', bytes: 42, sha256: DIGEST, mimeType: 'image/webp' }] })
  expect(signedExpiry).toEqual(expiresAt)
  expect(heads).toBe(1); expect(signs).toBe(1); expect(renderCalls).toBe(1)
  expect(updates[0].where).toMatchObject({ id: 'job', userId: 'owner', workerId: 'worker', status: 'leased', leaseHash: 'lease', attempt: 1, automaticRevoked: false })
  expect(updates[0].data.frameDigests).toEqual([{ digest: DIGEST, timestampMs: 0 }])
  expect(loads).toBeGreaterThanOrEqual(4)
})

function usePreparedInput() {
  const processingJobId = '11111111-1111-4111-8111-111111111111'
  row = context({ job: { inputPreparationId: 'preparation' } })
  Reflect.set(prisma.aiInputPreparation, 'findFirst', async (input: unknown) => {
    expect(input).toMatchObject({ where: { id: 'preparation', userId: 'owner', status: 'ready', variant: 'detailed-exact-v1' } })
    return { frames: [frame()], processingJobId, sourceProof: 'ready-source' }
  })
  return processingJobId
}

test('serves prepared input without rendering and rechecks the lease after signing', async () => {
  usePreparedInput()
  expect(await leasedArtifact(request())).toEqual({ frames: [{ url: 'https://storage.example/signed', bytes: 42, sha256: DIGEST, mimeType: 'image/webp' }] })
  expect(renderCalls).toBe(0)
  expect(updates[0].data.frameDigests).toEqual([{ digest: DIGEST, timestampMs: 0 }])
  onSign = () => { row = context({ job: { inputPreparationId: 'preparation', automaticRevoked: true } }) }
  expect(await leasedArtifact(request())).toBeNull()
})

test('changed prepared input is invalidated and the AI attempt is refunded without rendering', async () => {
  const processingJobId = usePreparedInput()
  cachedProof = 'new-generation'
  let invalidated = false
  Reflect.set(prisma.aiInputPreparation, 'updateMany', async (input: unknown) => {
    expect(input).toMatchObject({ where: { id: 'preparation', userId: 'owner', processingJobId, status: 'ready' }, data: { status: 'pending' } })
    invalidated = true
    return { count: 1 }
  })
  await expect(leasedArtifact(request())).rejects.toMatchObject({ status: 503, code: 'AI_PREVIEW_PENDING' })
  expect(invalidated).toBe(true)
  expect(updates.at(-1).data).toMatchObject({ status: 'queued', attempt: 0 })
  expect(signs).toBe(0)
  expect(renderCalls).toBe(0)
})

test('rejects stale lease, wrong owner, invalid session and ungranted executions before any artifact access', async () => {
  const nowPast = new Date(Date.now() - 1000)
  const cases = [
    context({ job: { status: 'queued' } }), context({ job: { automaticRevoked: true } }),
    context({ job: { leaseExpiresAt: nowPast } }), context({ job: { leaseHash: 'wrong' } }),
    context({ job: { workerId: 'other' } }), context({ job: { userId: 'other' } }),
    context({ job: { executionModelId: 'other' } }), context({ job: { executionModelId: null } }),
    context({ job: { task: 'invalid' } }), context({ file: makeFile({ userId: 'other' }) }),
    context({ file: makeFile({ status: 'deleted' }) }), context({ file: makeFile({ mimeType: 'application/pdf' }) }),
    context({ file: makeFile({ connectedAccount: { id: 'account', userId: 'other', status: 'connected' } as never }) }),
    context({ worker: null }), context({ worker: { ...worker(), status: 'paused' } }),
    context({ worker: { ...worker(), sessionHash: 'other' } }), context({ worker: { ...worker(), sessionExpiresAt: nowPast } }),
    context({ worker: { ...worker(), grants: [{ task: 'image.ocr', modelId: 'other', modelRevision: 'rev' }] } }),
    context({ worker: { ...worker(), user: { status: 'disabled', role: 'admin' } } }),
    context({ worker: { ...worker(), user: { status: 'active', role: 'user' } } }),
  ]
  for (const denied of cases) { row = denied; expect(await leasedArtifact(request())).toBeNull() }
  expect(renderCalls).toBe(0); expect(heads).toBe(0); expect(signs).toBe(0)
})

test('rechecks revoked lease, changed source and changed execution after rendering and signing', async () => {
  for (const mutation of [
    () => { row = context({ job: { automaticRevoked: true } }) },
    () => { row = context({ job: { attempt: 2 } }) },
    () => { row = context({ file: makeFile({ providerFileId: 'replaced' }) }) },
    () => { row = context({ worker: { ...worker(), status: 'revoked' } }) },
  ]) {
    row = context(); onRender = mutation
    expect(await leasedArtifact(request())).toBeNull()
  }
  row = context(); onRender = undefined; onSign = () => { row = context({ job: { automaticRevoked: true } }) }
  expect(await leasedArtifact(request())).toBeNull()
})

test('render failure or failed artifact HEAD defers without signing and without consuming an attempt', async () => {
  for (const failure of ['render', 'head']) {
    row = context(); updates = []; signs = 0; failRender = failure === 'render'; failHead = failure === 'head'
    await expect(leasedArtifact(request())).rejects.toMatchObject({ code: 'AI_PREVIEW_PENDING', status: 503 })
    expect(signs).toBe(0)
    expect(updates.at(-1).data).toMatchObject({ status: 'queued', attempt: 0, workerId: null, leaseHash: null, errorCode: 'AI_PREVIEW_PENDING' })
  }
})

test('failed digest binding or caller cancellation prevents URL issuance', async () => {
  bindingCount = 0
  expect(await leasedArtifact(request())).toBeNull()
  expect(signs).toBe(0)
  bindingCount = 1
  const controller = new AbortController(); controller.abort()
  expect(await leasedArtifact({ ...request(), signal: controller.signal })).toBeNull()
  expect(signs).toBe(0)
})


test('consented face video binds chronological receipt digests and signs each frame', async () => {
  const profile = findProfile(faceGrant)!
  const faceWorker = { ...worker(), grants: [faceGrant] }
  const video = makeFile({ mimeType: 'video/mp4' })
  const job = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision,
    profileId: profile.id, scopeEpoch: 3, videoFaceConsent: true }
  row = context({ file: video, worker: faceWorker, job })
  const secondDigest = 'b'.repeat(64)
  frames = [frame(0), { ...frame(1500), digest: secondDigest,
    key: `.9drive-private/processing/11111111-1111-4111-8111-111111111111/frame-1.webp/${secondDigest}` }]
  const result = await leasedArtifact({ ...request(), worker: faceWorker as never })
  expect(result?.frames.map(item => item.sha256)).toEqual([DIGEST, secondDigest])
  expect(result?.frames.every(item => item.url.startsWith('https://') && item.mimeType === 'image/webp')).toBe(true)
  expect(updates[0].data.frameDigests).toEqual([{ digest: DIGEST, timestampMs: 0 }, { digest: secondDigest, timestampMs: 1500 }])
  expect(published.frames).toEqual(frames)
  expect(published.proof).toBe('proof')
  expect(heads).toBe(2); expect(signs).toBe(2)
})

test('a missing canonical object is regenerated while a transient HEAD failure only defers the lease', async () => {
  const profile = findProfile(faceGrant)!
  const faceWorker = { ...worker(), grants: [faceGrant] }
  const job = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision,
    profileId: profile.id, scopeEpoch: 3, videoFaceConsent: true, frameDigests: [{ digest: DIGEST, timestampMs: 0 }] }
  row = context({ worker: faceWorker, job })
  const faceRequest = { ...request(), worker: faceWorker as never }
  cachedFrame = { ...frame(), key: 'obsolete' }
  failHead = true
  await expect(leasedArtifact(faceRequest)).rejects.toMatchObject({ code: 'AI_PREVIEW_PENDING' })
  expect(renderCalls).toBe(0)
  expect(signs).toBe(0)
  failHead = false
  const result = await leasedArtifact(faceRequest)
  expect(result?.frames[0].sha256).toBe(DIGEST)
  expect(renderCalls).toBe(1)
  expect(published.frames).toEqual(frames)
  expect(signs).toBe(1)
})

test('profile epoch, video consent and cloud restrictions deny face input before rendering', async () => {
  const profile = findProfile(faceGrant)
  expect(profile).toBeDefined()
  const faceWorker = { ...worker(), grants: [faceGrant] }
  const video = makeFile({ mimeType: 'video/mp4' })
  const job = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision,
    profileId: profile!.id, scopeEpoch: 3, videoFaceConsent: false }
  row = context({ file: video, worker: faceWorker, job })
  expect(await leasedArtifact({ ...request(), worker: faceWorker as never })).toBeNull()
  row = context({ file: video, worker: { ...faceWorker, managedKey: 'cloud' } as never, job: { ...job, videoFaceConsent: true } })
  expect(await leasedArtifact({ ...request(), worker: { ...faceWorker, managedKey: 'cloud' } as never })).toBeNull()
  Reflect.set(prisma.aiOwnerProfile, 'findFirst', async () => null)
  row = context({ worker: faceWorker, job })
  expect(await leasedArtifact({ ...request(), worker: faceWorker as never })).toBeNull()
  expect(renderCalls).toBe(0); expect(signs).toBe(0)
})


test('input route returns only direct frame references and uniformly denies invalid leases', async () => {
  const { issueToken, tokenHash } = await import('../../src/modules/ai/worker-auth.js')
  const { inputRouter } = await import('../../src/modules/ai/input.routes.js')
  const session = issueToken(), lease = issueToken()
  const jobId = '44444444-4444-4444-8444-444444444444'
  const liveWorker = { ...worker(), sessionHash: tokenHash(session) }
  row = { ...context({ worker: liveWorker }), id: jobId, leaseHash: tokenHash(lease) }
  Reflect.set(prisma.registeredWorker, 'findFirst', async () => liveWorker)
  Reflect.set(prisma.aiJob, 'findFirst', async ({ where }: any) => where.id === jobId ? row : null)
  async function get({ id = jobId, token = lease, bearer = session }: { id?: string; token?: string | null; bearer?: string } = {}) {
    const headers: Record<string, string> = { 'x-ai-schema-version': '4', authorization: `Bearer ${bearer}` }
    if (token !== null) headers['x-worker-lease'] = token
    return await new Promise<{ status: number; body: any; headers: Record<string, string> }>((resolve, reject) => {
      const response: any = {
        statusCode: 200, headers: {}, headersSent: false, destroyed: false,
        status(code: number) { this.statusCode = code; return this },
        set(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this },
        vary() { return this }, once() { return this }, off() { return this },
        json(body: unknown) { this.headersSent = true; resolve({ status: this.statusCode, body, headers: this.headers }); return this },
      }
      const req: any = { method: 'GET', url: `/jobs/${id}/input`, headers,
        headersDistinct: { authorization: [headers.authorization], ...(token !== null ? { 'x-worker-lease': [token] } : {}) },
        header(name: string) { return headers[name.toLowerCase()] }, get(name: string) { return headers[name.toLowerCase()] } }
      inputRouter(req, response, (error: any) => {
        if (error) resolve({ status: error.status ?? 500, body: { code: error.code }, headers: response.headers })
        else reject(new Error('unhandled route'))
      })
    })
  }
  const success = await get()
  expect(success.status).toBe(200)
  expect(success.body).toEqual({ frames: [{ url: 'https://storage.example/signed', bytes: 42, sha256: DIGEST, mimeType: 'image/webp' }] })
  expect(success.headers['cache-control']).toBe('private, no-store')
  expect(success.headers['x-content-type-options']).toBe('nosniff')
  for (const options of [{ token: null }, { token: '' }, { token: 'wrong-token' }, { id: 'invalid' }, { id: '55555555-5555-4555-8555-555555555555' }]) {
    const denied = await get(options)
    expect(denied.status).toBe(404)
    expect(denied.body).toEqual({ code: 'AI_INPUT_NOT_FOUND', message: 'Input not found.' })
  }
  expect((await get({ bearer: 'invalid' })).status).toBe(401)
})


test('real S3 metadata HEAD is cancellable and signed GET is short-lived', async () => {
  useRealArtifact = true
  const { encryptText } = await import('../../src/utils/crypto.js')
  const encrypted = encryptText('fixture')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    region: 'us-east-1', endpoint: 'https://storage.example.test', forcePathStyle: true, bucket: 'fixtures',
    accessKeyIdEncrypted: encrypted, secretAccessKeyEncrypted: encrypted,
  }))
  Reflect.set(prisma.privateArtifact, 'findFirst', async ({ where }: any) => ({
    objectKey: where.objectKey, verifiedEtag: '"current"', verifiedVersion: null,
  }))
  let headBytes = 42
  let stallHead = false
  const started = Promise.withResolvers<void>()
  const cancelled = Promise.withResolvers<void>()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation((async (command: unknown, options: { abortSignal: AbortSignal }) => {
    expect(command).toBeInstanceOf(HeadObjectCommand)
    expect(options.abortSignal).toBeInstanceOf(AbortSignal)
    if (stallHead) {
      await new Promise<never>((_resolve, reject) => {
        options.abortSignal.addEventListener('abort', () => {
          cancelled.resolve()
          reject(options.abortSignal.reason)
        }, { once: true })
        started.resolve()
      })
    }
    return { ETag: '"current"', ContentLength: headBytes, ContentType: 'image/webp', ChecksumSHA256: Buffer.from(DIGEST, 'hex').toString('base64'), $metadata: { httpStatusCode: 200 } }
  }) as typeof S3Client.prototype.send)
  try {
    const result = await leasedArtifact(request())
    const url = new URL(result!.frames[0]!.url)
    expect(url.protocol).toBe('https:')
    expect(url.hostname).toBe('storage.example.test')
    expect(url.pathname).toContain(frames[0]!.key)
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/)
    expect(Number(url.searchParams.get('X-Amz-Expires'))).toBeLessThanOrEqual(45)
    expect(result!.frames[0]).toMatchObject({ bytes: 42, sha256: DIGEST, mimeType: 'image/webp' })
    expect(send).toHaveBeenCalledTimes(1)
    headBytes = 41
    signs = 0
    await expect(leasedArtifact(request())).rejects.toMatchObject({ code: 'AI_PREVIEW_PENDING' })
    expect(signs).toBe(0)
    stallHead = true
    const controller = new AbortController()
    const pending = leasedArtifact({ ...request(), signal: controller.signal })
    await started.promise
    controller.abort()
    await expect(pending).resolves.toBeNull()
    await cancelled.promise
    expect(signs).toBe(0)
  } finally { send.mockRestore() }
})

test('concurrent consumers share one render; disconnecting one does not cancel the other', async () => {
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  onRender = async () => { start(); await gate }
  const controller = new AbortController()
  const first = leasedArtifact({ ...request(), signal: controller.signal })
  await started
  const second = leasedArtifact(request())
  await new Promise<void>(resolve => setImmediate(resolve))
  controller.abort()
  release()
  expect(await first).toBeNull()
  expect((await second)?.frames).toHaveLength(1)
  expect(renderCalls).toBe(1)
  expect(updates.filter(update => update.data.frameDigests).length).toBe(1)
})

test('lease deadline expiring during production prevents signing', async () => {
  onRender = () => { row = context({ job: { leaseExpiresAt: new Date(Date.now() - 1) } }) }
  expect(await leasedArtifact(request())).toBeNull()
  expect(signs).toBe(0)
})

test('face proof changes or profile scope revocation prevent publication and signing', async () => {
  const profile = findProfile(faceGrant)!
  const faceWorker = { ...worker(), grants: [faceGrant] }
  const job = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision,
    profileId: profile.id, scopeEpoch: 3, videoFaceConsent: true }
  const faceRequest = { ...request(), worker: faceWorker as never }
  row = context({ worker: faceWorker, job })
  proofs = ['before', 'after']
  expect(await leasedArtifact(faceRequest)).toBeNull()
  expect(published).toBeUndefined(); expect(signs).toBe(0)
  row = context({ worker: faceWorker, job }); proofs = ['proof']
  onRender = () => { Reflect.set(prisma.aiOwnerProfile, 'findFirst', async () => null) }
  expect(await leasedArtifact(faceRequest)).toBeNull()
  expect(published).toBeUndefined(); expect(signs).toBe(0)
})


test('disconnecting the last consumer aborts the shared render and never publishes', async () => {
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  onRender = async () => { start(); await gate }
  const controller = new AbortController()
  const pending = leasedArtifact({ ...request(), signal: controller.signal })
  await started
  controller.abort()
  expect(renderSignal?.aborted).toBe(true)
  release()
  expect(await pending).toBeNull()
  expect(signs).toBe(0)
})

const faceVideo = (index: number) => {
  const digest = index.toString(16).padStart(64, '0')
  return { ...frame(index * 1000), digest,
    key: `.9drive-private/processing/11111111-1111-4111-8111-111111111111/frame-${index}.webp/${digest}` }
}
function faceVideoContext() {
  const profile = findProfile(faceGrant)!
  const faceWorker = { ...worker(), grants: [faceGrant] }
  const video = makeFile({ mimeType: 'video/mp4' })
  const job = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision,
    profileId: profile.id, scopeEpoch: 3, videoFaceConsent: true }
  row = context({ file: video, worker: faceWorker, job })
  return { worker: faceWorker as never }
}
const waitFor = async (check: () => boolean) => {
  const deadline = Date.now() + 2000
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for frame I/O')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('frame metadata probes are capped and share one process budget across batches', async () => {
  frames = Array.from({ length: 12 }, (_, index) => faceVideo(index))
  const face = faceVideoContext()
  headHook = async () => { await new Promise(resolve => setTimeout(resolve, 10)) }
  const first = await leasedArtifact({ ...request(), id: 'job-a', worker: face.worker })
  expect(first?.frames.map(item => item.sha256)).toEqual(frames.map(item => item.digest))
  expect(heads).toBe(12); expect(maxConcurrentHeads).toBeLessThanOrEqual(3)
  expect(maxConcurrentHeads).toBeGreaterThanOrEqual(2)

  heads = signs = 0; maxConcurrentHeads = 0; activeHeads = 0
  await Promise.all([
    leasedArtifact({ ...request(), id: 'job-left', worker: face.worker }),
    leasedArtifact({ ...request(), id: 'job-right', worker: face.worker }),
  ])
  expect(heads).toBe(24)
  expect(maxConcurrentHeads).toBeLessThanOrEqual(3)
  expect(maxConcurrentHeads).toBeGreaterThanOrEqual(2)
})

test('failed frame probe stops queued probes and releases shared slots', async () => {
  frames = Array.from({ length: 12 }, (_, index) => faceVideo(index))
  const face = faceVideoContext()
  let calls = 0
  let ready!: () => void, release!: () => void
  const threeStarted = new Promise<void>(resolve => { ready = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  headHook = async () => {
    const call = ++calls
    if (call === 3) ready()
    if (call === 1) { await threeStarted; throw new HttpError(409, 'ARTIFACT_STALE', 'Changed generation') }
    await gate
  }
  try {
    await expect(leasedArtifact({ ...request(), worker: face.worker })).rejects.toMatchObject({ code: 'AI_PREVIEW_PENDING' })
    expect(calls).toBe(3)
    expect(signs).toBe(0)
  } finally {
    release()
  }
  await waitFor(() => activeHeads === 0)
  headHook = undefined
  heads = maxConcurrentHeads = 0
  const next = await leasedArtifact({ ...request(), id: 'job-next', worker: face.worker })
  expect(next?.frames).toHaveLength(12)
  expect(maxConcurrentHeads).toBeLessThanOrEqual(3)
})

test('caller cancellation stops queued probes without waiting for active metadata reads', async () => {
  frames = Array.from({ length: 12 }, (_, index) => faceVideo(index))
  const face = faceVideoContext()
  let calls = 0
  let ready!: () => void, release!: () => void
  const threeStarted = new Promise<void>(resolve => { ready = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  headHook = async () => {
    const call = ++calls
    if (call === 3) ready()
    await gate
  }
  const controller = new AbortController()
  const pending = leasedArtifact({ ...request(), worker: face.worker, signal: controller.signal })
  await threeStarted
  controller.abort()
  try {
    expect(await pending).toBeNull()
    expect(calls).toBe(3)
    expect(signs).toBe(0)
  } finally {
    release()
  }
  await waitFor(() => activeHeads === 0)
  headHook = undefined
  const next = await leasedArtifact({ ...request(), id: 'job-after-cancel', worker: face.worker })
  expect(next?.frames).toHaveLength(12)
})

function faceJobContext({
  mimeType = 'video/mp4',
  job = {},
}: {
  mimeType?: string
  job?: Record<string, unknown>
} = {}) {
  const profile = findProfile(faceGrant)!
  const faceWorker = { ...worker(), grants: [faceGrant] }
  const source = makeFile({ mimeType })
  const rowJob = { ...faceGrant, executionModelId: faceGrant.modelId, executionModelRevision: faceGrant.modelRevision,
    profileId: profile.id, scopeEpoch: 3, videoFaceConsent: true,
    createdAt: new Date('2027-01-01T12:00:00.000Z'), ...job }
  row = context({ file: source, worker: faceWorker, job: rowJob })
  return { worker: faceWorker as never, profile }
}

test('pinned adaptive face jobs opt into events only at the immutable createdAt cutoff', async () => {
  const original = process.env.AI_FACE_EVENTS_NOT_BEFORE
  try {
    delete process.env.AI_FACE_EVENTS_NOT_BEFORE
    let ctx = faceJobContext({ mimeType: 'image/webp' })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).not.toBeNull()
    expect(renderOptions?.faceSampling).toBeUndefined()

    process.env.AI_FACE_EVENTS_NOT_BEFORE = '2027-01-01T12:00:00Z'
    ctx = faceJobContext({ mimeType: 'image/webp', job: { attempt: 4, queuedAt: new Date(0) } })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).not.toBeNull()
    expect(renderOptions?.faceSampling).toBe('events-v1')

    ctx = faceJobContext({ mimeType: 'video/mp4', job: { attempt: 2, queuedAt: new Date(0) } })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).not.toBeNull()
    expect(renderOptions?.faceSampling).toBe('events-v1')

    ctx = faceJobContext({ mimeType: 'image/gif', job: { createdAt: new Date('2027-01-01T11:59:59.999Z') } })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).not.toBeNull()
    expect(renderOptions?.faceSampling).toBeUndefined()

    ctx = faceJobContext({ mimeType: 'image/png' })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).not.toBeNull()
    expect(renderOptions?.faceSampling).toBeUndefined()
  } finally {
    if (original === undefined) delete process.env.AI_FACE_EVENTS_NOT_BEFORE
    else process.env.AI_FACE_EVENTS_NOT_BEFORE = original
  }
})

test('retries reuse only the exact stored ordered digest and timestamp manifest', async () => {
  const secondDigest = 'b'.repeat(64)
  const second = { ...frame(1500), digest: secondDigest,
    key: `.9drive-private/processing/11111111-1111-4111-8111-111111111111/frame-1.webp/${secondDigest}` }
  const manifest = [{ digest: DIGEST, timestampMs: 0 }, { digest: secondDigest, timestampMs: 1500 }]

  let ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: [{ digest: DIGEST, timestampMs: 0 }] } })
  cachedFrame = frame(0)
  expect(await leasedArtifact({ ...request(), worker: ctx.worker })).not.toBeNull()
  expect(renderCalls).toBe(0); expect(heads).toBe(1); expect(signs).toBe(1)
  expect(published).toBeUndefined(); expect(updates).toHaveLength(0)

  cachedFrame = null; renderCalls = 0; heads = 0; signs = 0; updates = []; published = undefined
  frames = [frame(0), second]
  ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: manifest, attempt: 2 } })
  const refreshed = await leasedArtifact({ ...request(), worker: ctx.worker })
  expect(refreshed?.frames.map(item => item.sha256)).toEqual([DIGEST, secondDigest])
  expect(renderCalls).toBe(1); expect(heads).toBe(2); expect(signs).toBe(2)
  expect(updates[0].data.frameDigests).toEqual(manifest)
  expect(published.frames).toEqual(frames)

  const mismatches = [
    { stored: [{ digest: 'c'.repeat(64), timestampMs: 0 }], rendered: [frame(0)] },
    { stored: [{ digest: DIGEST, timestampMs: 100 }], rendered: [frame(0)] },
    { stored: [{ digest: DIGEST, timestampMs: 0 }], rendered: [frame(0), second] },
    { stored: manifest, rendered: [second, frame(0)] },
  ]
  for (const mismatch of mismatches) {
    renderCalls = 0; heads = 0; signs = 0; updates = []; published = undefined
    frames = mismatch.rendered
    ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: mismatch.stored, attempt: 2 } })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).toBeNull()
    expect(renderCalls).toBe(1); expect(heads).toBe(0); expect(signs).toBe(0)
    expect(published).toBeUndefined(); expect(updates).toHaveLength(0)
  }

  for (const malformed of [
    [{ digest: 'bad', timestampMs: 0 }],
    [{ digest: DIGEST, timestampMs: 100 }, { digest: DIGEST, timestampMs: 0 }],
    [{ digest: DIGEST, timestampMs: 0, extra: true }],
    'not-an-array',
    Array.from({ length: 13 }, (_, timestampMs) => ({ digest: DIGEST, timestampMs })),
  ]) {
    renderCalls = 0; heads = 0; signs = 0; updates = []; published = undefined
    ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: malformed } })
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).toBeNull()
    expect(renderCalls).toBe(0); expect(heads).toBe(0); expect(signs).toBe(0)
    expect(published).toBeUndefined(); expect(updates).toHaveLength(0)
  }
})

test('fresh current lease manifest and scope are rechecked around cached selection and signing', async () => {
  const manifest = [{ digest: DIGEST, timestampMs: 0 }]
  const mutations = [
    { label: 'missing', mutate: () => { row = { ...row!, frameDigests: null } } },
    { label: 'malformed', mutate: () => {
      row = { ...row!, frameDigests: [{ digest: 'bad', timestampMs: 0 }] }
    } },
    { label: 'different', mutate: () => {
      row = { ...row!, frameDigests: [{ digest: 'c'.repeat(64), timestampMs: 0 }] }
    } },
    { label: 'lost scope', mutate: () => {
      row = { ...row!, automaticRevoked: true }
    } },
  ]
  for (const { mutate } of mutations) {
    renderCalls = heads = signs = 0; updates = []; published = undefined
    onSign = undefined; headHook = undefined; onBind = undefined
    const ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: manifest } })
    cachedFrame = frame(0)
    headHook = mutate
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).toBeNull()
    expect(renderCalls).toBe(0); expect(heads).toBe(1); expect(signs).toBe(0)
    expect(published).toBeUndefined(); expect(updates).toHaveLength(0)
  }

  for (const mutate of [
    () => { row = { ...row!, frameDigests: [{ digest: 'd'.repeat(64), timestampMs: 0 }] } },
    () => { row = { ...row!, automaticRevoked: true } },
  ]) {
    renderCalls = heads = signs = 0; updates = []; published = undefined
    headHook = undefined; onBind = undefined
    const ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: manifest } })
    cachedFrame = frame(0)
    onSign = mutate
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).toBeNull()
    expect(renderCalls).toBe(0); expect(heads).toBe(1); expect(signs).toBe(1)
    expect(published).toBeUndefined(); expect(updates).toHaveLength(0)
  }
})

test('fresh render rechecks current manifest and source, and CAS blocks stale canonical publication', async () => {
  const mutations = [
    () => { row = { ...row!, frameDigests: [{ digest: 'c'.repeat(64), timestampMs: 0 }] } },
    () => { row = { ...row!, file: makeFile({ providerFileId: 'replaced' }) } },
    () => { row = { ...row!, automaticRevoked: true } },
  ]
  for (const mutate of mutations) {
    renderCalls = heads = signs = 0; updates = []; published = undefined
    cachedFrame = null; onSign = undefined; headHook = undefined; onBind = undefined
    const ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: null } })
    frames = [frame(0)]
    headHook = mutate
    expect(await leasedArtifact({ ...request(), worker: ctx.worker })).toBeNull()
    expect(renderCalls).toBe(1); expect(heads).toBe(1); expect(signs).toBe(0)
    expect(published).toBeUndefined(); expect(updates).toHaveLength(0)
  }

  renderCalls = heads = signs = 0; updates = []; published = undefined
  cachedFrame = null; onSign = undefined; headHook = undefined; onBind = undefined
  const ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: null } })
  frames = [frame(0)]
  onBind = () => {
    row = { ...row!, frameDigests: [{ digest: 'd'.repeat(64), timestampMs: 0 }] }
  }
  expect(await leasedArtifact({ ...request(), worker: ctx.worker })).toBeNull()
  expect(renderCalls).toBe(1); expect(heads).toBe(1); expect(signs).toBe(0)
  expect(published).toBeUndefined(); expect(updates).toHaveLength(1)
})

test('coalesced consumers revalidate fresh manifests and support initial null to bound', async () => {
  let start!: () => void, release!: () => void
  const started = new Promise<void>(resolve => { start = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: null } })
  frames = [frame(0)]
  onRender = async () => { start(); await gate }
  const first = leasedArtifact({ ...request(), worker: ctx.worker })
  await started
  const second = leasedArtifact({ ...request(), worker: ctx.worker })
  await new Promise<void>(resolve => setImmediate(resolve))
  release()
  const [left, right] = await Promise.all([first, second])
  expect(left?.frames).toHaveLength(1); expect(right?.frames).toHaveLength(1)
  expect(renderCalls).toBe(1); expect(heads).toBe(1); expect(signs).toBe(2)
  expect(updates.filter(update => update.data.frameDigests).length).toBe(1)
  expect(published.frames).toEqual(frames)
})

test('joined consumer with an already-bound mismatched snapshot is rejected', async () => {
  const manifestM1 = [{ digest: DIGEST, timestampMs: 0 }]
  const manifestM0 = [{ digest: 'c'.repeat(64), timestampMs: 0 }]
  renderCalls = heads = signs = 0; updates = []; published = undefined
  onRender = undefined; onSign = undefined; onBind = undefined
  const ctx = faceJobContext({ mimeType: 'image/webp', job: { frameDigests: manifestM1 } })
  cachedFrame = frame(0)
  let headStarted!: () => void, headRelease!: () => void
  const headEntered = new Promise<void>(resolve => { headStarted = resolve })
  const headGate = new Promise<void>(resolve => { headRelease = resolve })
  headHook = async () => { headStarted(); await headGate }
  const first = leasedArtifact({ ...request(), worker: ctx.worker })
  await headEntered
  row = { ...row!, frameDigests: manifestM0 }
  const second = leasedArtifact({ ...request(), worker: ctx.worker })
  await new Promise<void>(resolve => setImmediate(resolve))
  row = { ...row!, frameDigests: manifestM1 }
  headRelease()
  const [left, right] = await Promise.all([first, second])
  expect(left?.frames).toHaveLength(1); expect(right).toBeNull()
  expect(renderCalls).toBe(0); expect(heads).toBe(1); expect(signs).toBe(1)
  expect(published).toBeUndefined(); expect(updates).toHaveLength(0)
})
