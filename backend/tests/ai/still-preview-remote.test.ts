import { afterEach, expect, mock, test } from 'bun:test'
import { DIGEST, JOB_ID, file, receiptDispatch, signal } from './receipt-preview-fixture.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  VIDEO_FACE_ANALYSIS_ENABLED: 'true',
})
const { prisma } = await import('../../src/config/prisma.js')
const { sourceVersion } = await import('../../src/modules/media/version.js')
const recovered = await import('../../src/modules/media/recovered-input.js')
const restrictions = await import('../../src/modules/recovery/restrictions.js')
let cropInputResult: { pin: string | null; bytes: number; mime: string; artifact?: unknown } =
  { pin: null, bytes: 100, mime: 'image/png' }
let validPin: string | null = null
let pinnedArtifact = { key: '.9drive-private/recovery-v1/fixture', bytes: 100, mime: 'image/png', digest: 'f'.repeat(64) }
let pinnedCalls = 0
let cropCalls = 0
let cropDb: unknown
let assertCalls = 0
let restricted = false
const blocked = () => Object.assign(new Error('unavailable'), { status: 404, code: 'PREVIEW_UNAVAILABLE' })
mock.module('../../src/modules/recovery/restrictions.js', () => ({ ...restrictions,
  assertOriginalPreviewAllowed: async () => { assertCalls++; if (restricted) throw blocked() },
}))
mock.module('../../src/modules/media/recovered-input.js', () => ({ ...recovered,
  cropRecoveryInput: async (_file: unknown, db: unknown) => { cropCalls++; cropDb = db; return cropInputResult },
  pinnedRecoveryPresentation: async (_file: unknown, pin: string) => {
    pinnedCalls++
    if (pin !== validPin) throw blocked()
    return pinnedArtifact
  },
}))
const { createVisualFrames } = await import('../../src/modules/ai/still-preview.js')
const { MAX_PREVIEW_BYTES } = await import('../../src/modules/ai/input-rendition.js')
const { MAX_STILL_BYTES } = await import('../../src/modules/ai/preview-policy.js')
const originalFindFirst = prisma.file.findFirst
afterEach(() => {
  Reflect.set(prisma.file, 'findFirst', originalFindFirst)
  cropInputResult = { pin: null, bytes: 100, mime: 'image/png' }
  validPin = null
  pinnedArtifact = { key: '.9drive-private/recovery-v1/fixture', bytes: 100, mime: 'image/png', digest: 'f'.repeat(64) }
  pinnedCalls = 0; cropCalls = 0; cropDb = undefined; assertCalls = 0; restricted = false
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
      expect(request.rangeSource).toBeUndefined()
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

test('pinned still preview skips original restrictions and reports recovery pin and recovered size', async () => {
  const source = file(); lookup(source)
  const pin = `recovery:${'d'.repeat(64)}:${'e'.repeat(64)}`
  restricted = true
  validPin = pin
  pinnedArtifact = { ...pinnedArtifact, bytes: 4321, mime: 'image/png' }
  cropInputResult = { pin, bytes: 4321, mime: 'image/png', artifact: pinnedArtifact }
  const frames = await createVisualFrames({ ...options(source), recoveryPin: pin,
    dispatch: receiptDispatch({ inspect: request => {
      expect(request.sourceRef).toEqual({ id: source.id, size: 4321, version: sourceVersion(source), recoveryPin: pin })
      expect(request.rangeSource).toBeUndefined()
      expect(request.params).toEqual({ mediaTask: 'image.ocr', edge: 1536, mimeType: 'image/png',
        singleFrame: false, adaptiveFace: false })
    } }) })
  expect(frames.length).toBe(1)
  expect(assertCalls).toBe(0)
  expect(cropCalls).toBe(1)
  expect(cropDb).toBe(prisma)
  expect(pinnedCalls).toBeGreaterThan(0)
})

test('pinned video preview uses recovered bytes for source, range and params', async () => {
  const source = file({ mimeType: 'video/mp4', sizeBytes: 12345n }); lookup(source)
  const pin = `recovery:${'d'.repeat(64)}:${'e'.repeat(64)}`
  validPin = pin
  pinnedArtifact = { ...pinnedArtifact, bytes: 4321, mime: 'video/mp4' }
  cropInputResult = { pin, bytes: 4321, mime: 'video/mp4', artifact: pinnedArtifact }
  const frames = await createVisualFrames({ ...options(source), task: 'face.analysis', recoveryPin: pin,
    dispatch: receiptDispatch({ adaptiveFace: true, timestamps: [0, 1000], inspect: request => {
      expect(request.sourceRef).toEqual({ id: source.id, size: 4321, version: sourceVersion(source), recoveryPin: pin })
      expect(request.rangeSource).toEqual({ size: 4321 })
      expect(request.params).toEqual({ mediaTask: 'face.analysis', edge: 1536, mimeType: 'video/mp4',
        singleFrame: false, adaptiveFace: true, inputMode: 'range', sizeBytes: 4321 })
    } }) })
  expect(frames.map(frame => frame.timestampMs)).toEqual([0, 1000])
})

test('preview checks fail when the recovery pin changes after dispatch starts', async () => {
  const source = file(); lookup(source)
  const pin = `recovery:${'d'.repeat(64)}:${'e'.repeat(64)}`
  const changed = `recovery:${'a'.repeat(64)}:${'b'.repeat(64)}`
  validPin = pin
  pinnedArtifact = { ...pinnedArtifact, bytes: 4321, mime: 'image/png' }
  cropInputResult = { pin, bytes: 4321, mime: 'image/png', artifact: pinnedArtifact }
  let checked: boolean | undefined
  await expect(createVisualFrames({ ...options(source), recoveryPin: pin,
    dispatch: receiptDispatch({ inspect: async request => {
      validPin = changed
      checked = await request.check?.()
    } }) })).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  expect(checked).toBe(false)
  expect(pinnedCalls).toBeGreaterThanOrEqual(2)
})

test('pinned preview rejects a pin mismatch and validates recovered size and mime before dispatch', async () => {
  const source = file(); lookup(source)
  const pin = `recovery:${'d'.repeat(64)}:${'e'.repeat(64)}`
  let dispatched = false
  const dispatch = async () => { dispatched = true; return {} }
  cropInputResult = { pin: 'recovery:other', bytes: 100, mime: 'image/png' }
  await expect(createVisualFrames({ ...options(source), recoveryPin: pin, dispatch }))
    .rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  for (const [input, code] of [
    [{ bytes: MAX_STILL_BYTES + 1, mime: 'image/png' }, 'THUMBNAIL_TOO_LARGE'],
    [{ bytes: 100, mime: 'application/pdf' }, 'THUMBNAIL_UNSUPPORTED'],
    [{ bytes: 0, mime: 'image/png' }, 'THUMBNAIL_UNSUPPORTED'],
    [{ bytes: 1.5, mime: 'image/png' }, 'THUMBNAIL_UNSUPPORTED'],
  ] as const) {
    cropInputResult = { pin, ...input }
    await expect(createVisualFrames({ ...options(source), recoveryPin: pin, dispatch }))
      .rejects.toMatchObject({ code })
  }
  expect(dispatched).toBe(false)
})

test('unpinned preview preserves the original source size and skips recovery resolution', async () => {
  const source = file(); lookup(source)
  await createVisualFrames({ ...options(source), dispatch: receiptDispatch({ inspect: request => {
    const ref = request.sourceRef
    expect(ref).toEqual({ id: source.id, size: 100, version: sourceVersion(source) })
    if (!ref) throw new Error('missing sourceRef')
    expect('recoveryPin' in ref).toBe(false)
  } }) })
  expect(cropCalls).toBe(0)
  expect(pinnedCalls).toBe(0)
  expect(assertCalls).toBe(1)
})
