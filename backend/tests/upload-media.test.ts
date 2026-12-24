import { test } from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { uploadMimeType, uploadCaptureFields } = require('../src/modules/uploads/upload-media.js')

test('only infer missing camera MIME types from known image brands', () => {
  const generic = 'application/octet-stream'
  const header = Buffer.from('0000ftypheic0000')
  assert.equal(uploadMimeType(generic, header), 'image/heic')
  assert.equal(uploadMimeType('', Buffer.from('0000ftypavif0000')), 'image/avif')
  assert.equal(uploadMimeType('video/mp4', header), 'video/mp4')
  assert.equal(uploadMimeType(generic, Buffer.from('0000ftypisom0000')), generic)
  assert.equal(uploadMimeType(generic, Buffer.from('photo.heic')), generic)
})

test('date a multipart upload before publishing without affecting unrelated files', async () => {
  const bytes = await sharp({ create: { width: 10, height: 10, channels: 3, background: 'navy' } })
    .withExif({ IFD2: { DateTimeOriginal: '2021:09:11 12:00:00' } }).jpeg().toBuffer()
  const meta = await uploadCaptureFields('image/jpeg', bytes)
  assert.equal(meta.capturedAt.toISOString(), '2021-09-11T12:00:00.000Z')
  assert.deepEqual(meta.galleryAt, meta.capturedAt)
  assert.ok(meta.mediaIndexedAt instanceof Date)
  assert.deepEqual(await uploadCaptureFields('text/plain', bytes), {})
})
