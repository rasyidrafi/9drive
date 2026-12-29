import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { UploadPartCommand } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('S3 multipart parts retain fixed length and signed headers without checksum trailers', async () => {
  const { createS3Client } = await import('../src/modules/s3/s3-pool.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const client = createS3Client({
    region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test-key'), secretAccessKeyEncrypted: encryptText('test-secret'),
  }, { maxAttempts: 1 })
  let headers: Record<string, string> | undefined
  client.config.requestHandler = {
    handle: async (request) => {
      headers = request.headers
      return { response: { statusCode: 200, headers: { etag: '"part"' }, body: Readable.from([]) } }
    },
    destroy() {},
    metadata: { handlerProtocol: 'http/1.1' },
  }
  try {
    await client.send(new UploadPartCommand({
      Bucket: 'bucket', Key: 'object', UploadId: 'upload', PartNumber: 1280,
      ContentLength: 8 * 1024 * 1024, Body: Readable.from([Buffer.alloc(1)]),
    }))
    assert.ok(headers)
    assert.equal(headers['content-length'], String(8 * 1024 * 1024))
    assert.match(headers.authorization, /^AWS4-HMAC-SHA256 /)
    assert.equal(headers['x-amz-content-sha256'], 'UNSIGNED-PAYLOAD')
    assert.equal(headers['content-encoding'], undefined)
    assert.equal(headers['x-amz-trailer'], undefined)
  } finally {
    client.destroy()
  }
})
