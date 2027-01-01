import { afterEach, beforeAll, expect, mock, test } from 'bun:test'
import { DIGEST, JOB_ID, file, receiptDispatch, signal } from './receipt-preview-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  VIDEO_FACE_ANALYSIS_ENABLED: 'true',
})
const { prisma } = await import('../../src/config/prisma.js')
const { sourceVersion } = await import('../../src/modules/media/version.js')
const restrictions = await import('../../src/modules/verification/restrictions.js')
let assertCalls = 0
let restricted = false
const blocked = () => Object.assign(new Error('unavailable'), { status: 404, code: 'PREVIEW_UNAVAILABLE' })
mock.module('../../src/modules/verification/restrictions.js', () => ({ ...restrictions,
  assertOriginalPreviewAllowed: async () => { assertCalls++; if (restricted) throw blocked() },
}))
const { createVisualFrames } = await import('../../src/modules/ai/still-preview.js')
const { faceEventsCutoff, faceSamplingForJob, resolvePreviewFaceSampling } = await import('../../src/modules/ai/still-preview-remote.js')
const { loadProfileCatalog, findProfile } = await import('../../src/modules/ai/profile-catalog.js')
const { faceGrant } = await import('./face-fixture.js')
const { MAX_PREVIEW_BYTES } = await import('../../src/modules/ai/input-rendition.js')
const { MAX_FACE_BINARY_BYTES } = await import('../../src/modules/ai/frame-wire.js')
const { MAX_STILL_BYTES } = await import('../../src/modules/ai/preview-policy.js')
beforeAll(loadProfileCatalog)
const originalFindFirst = prisma.file.findFirst
const originalCutoff = process.env.AI_FACE_EVENTS_NOT_BEFORE
const originalVideoFace = process.env.VIDEO_FACE_ANALYSIS_ENABLED
afterEach(() => {
  Reflect.set(prisma.file, 'findFirst', originalFindFirst)
  assertCalls = 0; restricted = false
  if (originalCutoff === undefined) delete process.env.AI_FACE_EVENTS_NOT_BEFORE
  else process.env.AI_FACE_EVENTS_NOT_BEFORE = originalCutoff
  if (originalVideoFace === undefined) delete process.env.VIDEO_FACE_ANALYSIS_ENABLED
  else process.env.VIDEO_FACE_ANALYSIS_ENABLED = originalVideoFace
})

function lookup(current: ReturnType<typeof file> | (() => ReturnType<typeof file> | null)) {
  Reflect.set(prisma.file, 'findFirst', async (query: any) => {
    expect(query.where).toEqual({ id: 'file', userId: 'owner', status: 'active', deletedAt: null })
    return (typeof current === 'function' ? current() : current) as never
  })
}
const options = (source = file()) => ({ file: source, task: 'image.ocr', edge: 1536 as const,
  signal: signal(), authorize: async () => true })

test('dispatches metadata only, accepts verified receipt and checks authority again', async () => {
  const source = file(); lookup(source)
  let checks = 0
  const frames = await createVisualFrames({ ...options(source), authorize: async () => { checks++; return true },
    dispatch: receiptDispatch({ inspect: async request => {
      expect(request.task).toBe('ai.preview')
      expect(request.sourceRef).toEqual({ id: source.id, size: 100, version: sourceVersion(source) })
      expect('input' in request).toBe(false); expect(request.outputDir).toBeUndefined()
      expect(request.rangeSource).toBeUndefined(); expect('singleAttempt' in request).toBe(false)
      expect(request.params).toEqual({ mediaTask: 'image.ocr', edge: 1536, mimeType: 'image/png', singleFrame: false, adaptiveFace: false })
      expect(await request.check?.()).toBe(true)
    } }) })
  expect(checks).toBe(3)
  expect(frames).toEqual([{ key: `.9drive-private/processing/${JOB_ID}/frame-0.webp/${DIGEST}`,
    bytes: 42, digest: DIGEST, mime: 'image/webp', timestampMs: 0 }])
  expect('encoded' in frames[0]!).toBe(false)
})

test('video submits range metadata, never a byte reader', async () => {
  const source = file({ mimeType: 'video/mp4', sizeBytes: 12345n }); lookup(source)
  const frames = await createVisualFrames({ ...options(source), task: 'face.analysis',
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps: [0, 1000], inspect: request => {
      expect(request.rangeSource).toEqual({ size: 12345 })
      expect(request.params.inputMode).toBe('range')
      expect('input' in request).toBe(false)
    } }) })
  expect(frames.map(frame => frame.timestampMs)).toEqual([0, 1000])
})

test('rejects malformed, oversized, mismatched or non-WebP receipts', async () => {
  const source = file(); lookup(source)
  for (const changes of [
    { bytes: 0 }, { bytes: MAX_PREVIEW_BYTES + 1 }, { bytes: 1.5 }, { digest: 'bad' },
    { mime: 'image/png' }, { key: `.9drive-private/processing/${JOB_ID}/frame-0.webp/${'b'.repeat(64)}` },
    { extra: true },
  ]) {
    await expect(createVisualFrames({ ...options(source), dispatch: receiptDispatch({ receipt: (_index, value) => ({ ...value, ...changes }) }) }))
      .rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  }
})

test('rejects malformed manifests, wrong order, count, names and adaptive contract', async () => {
  const source = file(); lookup(source)
  const cases = [
    { frames: [] }, { frames: [{ file: '../frame-0.webp', timestampMs: 0 }] },
    { frames: [{ file: 'frame-1.webp', timestampMs: 0 }] },
    { frames: [{ file: 'frame-0.webp', timestampMs: 1 }, { file: 'frame-1.webp', timestampMs: 0 }] },
    { frames: [{ file: 'frame-0.webp', timestampMs: -1 }] },
    { frames: [{ file: 'frame-0.webp', timestampMs: 0 }], adaptiveFace: true },
    { frames: [{ file: 'frame-0.webp', timestampMs: 0 }], extra: true },
  ]
  for (const result of cases) await expect(createVisualFrames({ ...options(source),
    dispatch: receiptDispatch({ timestamps: [0, 1], result }) })).rejects.toBeDefined()
  await expect(createVisualFrames({ ...options(source), task: 'image.caption',
    dispatch: receiptDispatch({ timestamps: [0, 1] }) })).rejects.toBeDefined()
})

test('access or source revocation before and after dispatch fails closed', async () => {
  const source = file(); let current: ReturnType<typeof file> | null = source; lookup(() => current)
  let dispatched = false
  await expect(createVisualFrames({ ...options(source), authorize: async () => false,
    dispatch: async () => { dispatched = true; return {} } })).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  expect(dispatched).toBe(false)
  await expect(createVisualFrames({ ...options(source), dispatch: receiptDispatch({ inspect: () => { current = null } }) }))
    .rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  current = source
  await expect(createVisualFrames({ ...options(source), dispatch: receiptDispatch({ inspect: () => { current = file({ sizeBytes: 101n }) } }) }))
    .rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
})

test('dispatch failure and missing receipts never trigger local rendering', async () => {
  const source = file(); lookup(source)
  for (const dispatch of [async () => { throw new Error('offline') }, async () => ({})])
    await expect(createVisualFrames({ ...options(source), dispatch })).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
})


test('caller cancellation propagates to the worker signal and prevents receipt delivery', async () => {
  const source = file(); lookup(source)
  const controller = new AbortController()
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  let observed = false
  const pending = createVisualFrames({ ...options(source), signal: controller.signal,
    dispatch: receiptDispatch({ inspect: async request => {
      started()
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      observed = request.signal.aborted
      expect(await request.check?.()).toBe(false)
    } }) })
  await ready
  controller.abort()
  await expect(pending).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  expect(observed).toBe(true)
})

test('preview preserves the original source size', async () => {
  const source = file(); lookup(source)
  await createVisualFrames({ ...options(source), dispatch: receiptDispatch({ inspect: request => {
    const ref = request.sourceRef
    expect(ref).toEqual({ id: source.id, size: 100, version: sourceVersion(source) })
    if (!ref) throw new Error('missing sourceRef')
  } }) })
  expect(assertCalls).toBe(1)
})

test('face event cutoff is strict UTC and eligibility is pinned to immutable job createdAt', () => {
  const profile = findProfile(faceGrant)
  expect(profile).toBeDefined()
  const createdAt = new Date('2027-01-01T12:00:00.000Z')
  const base = {
    job: { createdAt },
    profile,
    task: 'face.analysis',
    mimeType: 'image/webp',
    edge: 1536 as const,
    singleFrame: false,
    adaptiveFace: true,
  }
  expect(faceEventsCutoff(undefined)).toBeUndefined()
  expect(faceEventsCutoff('')).toBeUndefined()
  expect(faceEventsCutoff('2027-01-01T12:00:00Z')?.toISOString()).toBe('2027-01-01T12:00:00.000Z')
  for (const bad of ['2027-01-01', '2027-01-01T12:00:00+00:00', '2027-01-01T12:00:00', 'not-a-date', ' ']) {
    expect(() => faceEventsCutoff(bad)).toThrow('AI_FACE_EVENTS_NOT_BEFORE must be a UTC ISO 8601 timestamp')
  }

  delete process.env.AI_FACE_EVENTS_NOT_BEFORE
  expect(faceSamplingForJob(base)).toBeUndefined()

  process.env.AI_FACE_EVENTS_NOT_BEFORE = '2027-01-01T12:00:00Z'
  expect(faceSamplingForJob(base)).toBe('events-v1')
  expect(faceSamplingForJob({ ...base, job: { createdAt: new Date(createdAt.getTime() - 1) } })).toBeUndefined()
  const retryJob = { createdAt, attempt: 9, queuedAt: new Date(0) }
  expect(faceSamplingForJob({ ...base, job: retryJob })).toBe('events-v1')

  for (const overrides of [
    { task: 'image.ocr' },
    { adaptiveFace: false },
    { singleFrame: true },
    { edge: 384 as const },
    { mimeType: 'image/png' },
    { mimeType: 'image/jpeg' },
    { profile: { ...profile!, modelRevision: 'retired' } },
    { profile: { ...profile!, sampling: 'single-v1', maxFrames: 1 } },
    { profile: undefined },
  ]) {
    expect(faceSamplingForJob({ ...base, ...overrides } as typeof base)).toBeUndefined()
  }
  expect(faceSamplingForJob({ ...base, mimeType: 'image/gif' })).toBe('events-v1')
  expect(faceSamplingForJob({ ...base, mimeType: 'video/mp4' })).toBe('events-v1')
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'false'
  expect(faceSamplingForJob({ ...base, mimeType: 'video/mp4' })).toBeUndefined()
  process.env.VIDEO_FACE_ANALYSIS_ENABLED = 'true'

  process.env.AI_FACE_EVENTS_NOT_BEFORE = 'not-a-timestamp'
  expect(() => faceSamplingForJob(base)).toThrow('AI_FACE_EVENTS_NOT_BEFORE must be a UTC ISO 8601 timestamp')
})

test('event face sampling resolves only for multi-frame detailed animation or video', () => {
  expect(resolvePreviewFaceSampling({
    task: 'face.analysis', mimeType: 'image/webp', edge: 1536, singleFrame: false,
    adaptiveFace: true, faceSampling: 'events-v1',
  })).toBe('events-v1')
  expect(resolvePreviewFaceSampling({
    task: 'face.analysis', mimeType: 'video/mp4', edge: 1536, singleFrame: false,
    adaptiveFace: true, faceSampling: 'events-v1',
  })).toBe('events-v1')
  expect(resolvePreviewFaceSampling({
    task: 'face.analysis', mimeType: 'image/webp', edge: 1536, singleFrame: false,
    adaptiveFace: true,
  })).toBeUndefined()
  const invalid: Array<Parameters<typeof resolvePreviewFaceSampling>[0]> = [
    { task: 'image.ocr', mimeType: 'image/webp', edge: 1536, singleFrame: false, adaptiveFace: false, faceSampling: 'events-v1' },
    { task: 'face.analysis', mimeType: 'image/png', edge: 1536, singleFrame: false, adaptiveFace: true, faceSampling: 'events-v1' },
    { task: 'face.analysis', mimeType: 'image/webp', edge: 384, singleFrame: false, adaptiveFace: true, faceSampling: 'events-v1' },
    { task: 'face.analysis', mimeType: 'image/webp', edge: 1536, singleFrame: true, adaptiveFace: false, faceSampling: 'events-v1' },
    { task: 'face.analysis', mimeType: 'image/webp', edge: 1536, singleFrame: false, adaptiveFace: true, faceSampling: 'events-v2' as never },
  ]
  for (const request of invalid) {
    expect(() => resolvePreviewFaceSampling(request)).toThrow()
  }
})

test('event mode dispatches a private version token and keeps video range metadata only', async () => {
  const image = file({ mimeType: 'image/webp' }); lookup(image)
  let imageParams: Record<string, unknown> | undefined
  const frames = await createVisualFrames({ ...options(image), task: 'face.analysis',
    adaptiveFace: true, faceSampling: 'events-v1',
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps: [0, 200, 400], inspect: request => {
      imageParams = request.params
      expect(request.sourceRef).toEqual({ id: image.id, size: 100, version: sourceVersion(image) })
      expect('input' in request).toBe(false); expect(request.rangeSource).toBeUndefined()
      expect(request.singleAttempt).toBe(true)
      expect(request.params).toEqual({ mediaTask: 'face.analysis', edge: 1536, mimeType: 'image/webp',
        singleFrame: false, adaptiveFace: 'events-v1' })
    } }) })
  expect(imageParams?.adaptiveFace).toBe('events-v1')
  expect(frames.map(frame => frame.timestampMs)).toEqual([0, 200, 400])

  const video = file({ mimeType: 'video/mp4', sizeBytes: 12345n }); lookup(video)
  let videoParams: Record<string, unknown> | undefined
  const videoFrames = await createVisualFrames({ ...options(video), task: 'face.analysis',
    adaptiveFace: true, faceSampling: 'events-v1',
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps: [0, 1000], inspect: request => {
      videoParams = request.params
      expect(request.rangeSource).toEqual({ size: 12345 })
      expect('input' in request).toBe(false); expect(request.singleAttempt).toBe(true)
      expect(request.params).toEqual({ mediaTask: 'face.analysis', edge: 1536, mimeType: 'video/mp4',
        singleFrame: false, adaptiveFace: 'events-v1', inputMode: 'range', sizeBytes: 12345 })
    } }) })
  expect(videoParams?.adaptiveFace).toBe('events-v1')
  expect(videoFrames.map(frame => frame.timestampMs)).toEqual([0, 1000])
})

test('old engines rejecting the event token fail closed without fallback rendering', async () => {
  const source = file({ mimeType: 'image/webp' }); lookup(source)
  let calls = 0
  await expect(createVisualFrames({ ...options(source), task: 'face.analysis',
    adaptiveFace: true, faceSampling: 'events-v1',
    dispatch: async request => {
      calls++
      expect(request.params.adaptiveFace).toBe('events-v1')
      expect(request.singleAttempt).toBe(true)
      throw new Error('Invalid adaptive face preview mode.')
    } })).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  expect(calls).toBe(1)
})

test('event mode validates mode before access and keeps receipt count and byte bounds', async () => {
  const source = file({ mimeType: 'image/png' }); lookup(source)
  let dispatches = 0
  for (const request of [
    { task: 'face.analysis', adaptiveFace: true, faceSampling: 'events-v1' as const },
    { task: 'face.analysis', adaptiveFace: true, faceSampling: 'events-v1' as const, edge: 384 as const },
    { task: 'face.analysis', adaptiveFace: true, faceSampling: 'events-v1' as const, singleFrame: true },
    { task: 'face.analysis', adaptiveFace: true, faceSampling: 'events-v2' as never },
  ]) {
    await expect(createVisualFrames({ ...options(source), ...request,
      dispatch: async () => { dispatches++; return {} } })).rejects.toMatchObject({ code: 'THUMBNAIL_UNSUPPORTED' })
  }
  expect(dispatches).toBe(0)

  const webp = file({ mimeType: 'image/webp' }); lookup(webp)
  const timestamps = Array.from({ length: 12 }, (_, index) => index * 100)
  const accepted = await createVisualFrames({ ...options(webp), task: 'face.analysis',
    adaptiveFace: true, faceSampling: 'events-v1',
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps }) })
  expect(accepted).toHaveLength(12)
  await expect(createVisualFrames({ ...options(webp), task: 'face.analysis',
    adaptiveFace: true, faceSampling: 'events-v1',
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps: [...timestamps, 1200] }) }))
    .rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  await expect(createVisualFrames({ ...options(webp), task: 'face.analysis',
    adaptiveFace: true, faceSampling: 'events-v1',
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps: [0, 1, 2, 3, 4],
      receipt: (_index, value) => ({ ...value, bytes: Math.floor(MAX_FACE_BINARY_BYTES / 5) + 1 }) }) }))
    .rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
})
