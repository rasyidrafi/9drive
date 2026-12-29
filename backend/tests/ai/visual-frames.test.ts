import { afterEach, expect, test } from 'bun:test'
import { file, receiptDispatch, signal } from './receipt-preview-fixture.js'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  VIDEO_FACE_ANALYSIS_ENABLED: 'false',
})
const { prisma } = await import('../../src/config/prisma.js')
const { createVisualFrames } = await import('../../src/modules/ai/still-preview.js')
const { MAX_STILL_BYTES } = await import('../../src/modules/ai/preview-policy.js')
const originalFindFirst = prisma.file.findFirst
afterEach(() => { Reflect.set(prisma.file, 'findFirst', originalFindFirst) })
function setup(source = file()) {
  Reflect.set(prisma.file, 'findFirst', async () => source)
  return { file: source, task: 'image.ocr', edge: 1536 as const, signal: signal(), authorize: async () => true }
}

test('ordered still and adaptive face frames are receipt metadata, not bytes', async () => {
  const opts = setup(file({ mimeType: 'image/gif' }))
  const stills = await createVisualFrames({ ...opts, dispatch: receiptDispatch({ timestamps: [0, 200, 400] }) })
  expect(stills.map(frame => frame.timestampMs)).toEqual([0, 200, 400])
  expect(stills.every(frame => frame.mime === 'image/webp' && !('encoded' in frame))).toBe(true)
  const faces = await createVisualFrames({ ...opts, task: 'face.analysis', dispatch: receiptDispatch({ timestamps: [0, 200, 400], adaptiveFace: true }) })
  expect(faces.map(frame => frame.timestampMs)).toEqual([0, 200, 400])
  await expect(createVisualFrames({ ...opts, task: 'face.analysis', dispatch: receiptDispatch({ timestamps: [0] }) })).rejects.toBeDefined()
})

test('single-frame and caption requests cannot receive multiple frames', async () => {
  const opts = setup()
  for (const request of [{ ...opts, task: 'image.caption' }, { ...opts, singleFrame: true }, { ...opts, task: 'face.analysis', singleFrame: true }]) {
    await expect(createVisualFrames({ ...request, dispatch: receiptDispatch({ timestamps: [0, 1] }) })).rejects.toBeDefined()
    expect((await createVisualFrames({ ...request, dispatch: receiptDispatch() })).length).toBe(1)
  }
})

test('size, format, task, video-disabled and adaptive mismatch fail before dispatch', async () => {
  const opts = setup()
  let calls = 0
  const dispatch = async () => { calls++; return {} }
  for (const source of [file({ sizeBytes: 0n }), file({ sizeBytes: -1n }), file({ mimeType: 'application/pdf' }), file({ mimeType: 'video/mp4' })])
    await expect(createVisualFrames({ ...opts, file: source, dispatch })).rejects.toMatchObject({ code: 'THUMBNAIL_UNSUPPORTED' })
  await expect(createVisualFrames({ ...opts, task: 'invalid', dispatch })).rejects.toMatchObject({ code: 'THUMBNAIL_UNSUPPORTED' })
  await expect(createVisualFrames({ ...opts, adaptiveFace: true, dispatch })).rejects.toMatchObject({ code: 'THUMBNAIL_UNSUPPORTED' })
  await expect(createVisualFrames({ ...opts, file: file({ sizeBytes: BigInt(MAX_STILL_BYTES) + 1n }), dispatch })).rejects.toMatchObject({ code: 'THUMBNAIL_TOO_LARGE' })
  expect(calls).toBe(0)
})

test('abort and concurrency limits fail closed without fallback', async () => {
  const opts = setup()
  const controller = new AbortController(); controller.abort()
  await expect(createVisualFrames({ ...opts, signal: controller.signal, dispatch: receiptDispatch() })).rejects.toBeDefined()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let count = 0
  let ready!: () => void
  const allStarted = new Promise<void>(resolve => { ready = resolve })
  const dispatch = receiptDispatch({ inspect: async () => { if (++count === 4) ready(); await gate } })
  const pending = Array.from({ length: 4 }, () => createVisualFrames({ ...opts, dispatch }))
  try {
    await allStarted
    await expect(createVisualFrames({ ...opts, dispatch })).rejects.toMatchObject({ code: 'THUMBNAIL_BUSY' })
  } finally { release(); await Promise.all(pending) }
  expect((await createVisualFrames({ ...opts, dispatch: receiptDispatch() })).length).toBe(1)
})
