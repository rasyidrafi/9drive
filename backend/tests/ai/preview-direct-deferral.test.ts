import { expect, test } from 'bun:test'
import type { FileWithAccount } from '../../src/modules/ai/still-preview-source.js'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { remotePreviewFrames } = await import('../../src/modules/ai/still-preview-remote.js')

test('preview fails closed for unsupported providers without dispatching or checking access', async () => {
  const file = { provider: 'google', sizeBytes: 1n } as FileWithAccount
  let invoked = false
  await expect(remotePreviewFrames({
    file, task: 'face.analysis', mimeType: 'image/jpeg', edge: 384, singleFrame: true,
    signal: new AbortController().signal,
    authorize: async () => { invoked = true; return true },
    dispatch: async () => { invoked = true; return {} },
  })).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
  expect(invoked).toBe(false)
})

test('preview fails closed on revoked access or cancellation before dispatch', async () => {
  const file = { provider: 's3', sizeBytes: 1n } as FileWithAccount
  for (const aborted of [false, true]) {
    const controller = new AbortController()
    if (aborted) controller.abort()
    let dispatched = false
    await expect(remotePreviewFrames({
      file, task: 'face.analysis', mimeType: 'image/jpeg', edge: 384, singleFrame: true,
      signal: controller.signal, authorize: async () => false,
      dispatch: async () => { dispatched = true; return {} },
    })).rejects.toMatchObject({ code: 'THUMBNAIL_UNAVAILABLE' })
    expect(dispatched).toBe(false)
  }
})
