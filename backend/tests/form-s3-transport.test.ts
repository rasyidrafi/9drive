import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { Readable } from 'node:stream'
import { AbortMultipartUploadCommand, CreateMultipartUploadCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('S3 SDK streams fixed-length form parts over HTTP', async () => {
  const lengths: number[] = []
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    let bytes = 0
    for await (const chunk of req) bytes += chunk.length
    res.setHeader('Content-Type', 'application/xml')
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      return res.end('<CreateMultipartUploadResult><UploadId>fixture-upload</UploadId></CreateMultipartUploadResult>')
    }
    if (req.method === 'PUT' && url.searchParams.has('partNumber')) {
      assert.equal(Number(req.headers['content-length']), bytes)
      lengths.push(bytes)
      res.setHeader('ETag', `"part-${lengths.length}"`)
      return res.end()
    }
    if (req.method === 'POST' && url.searchParams.has('uploadId')) {
      return res.end('<CompleteMultipartUploadResult><ETag>"complete"</ETag></CompleteMultipartUploadResult>')
    }
    res.statusCode = 500
    res.end('<Error><Code>UnexpectedRequest</Code></Error>')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
  const port = (server.address() as { port: number }).port
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prepareFormUpload } = await import('../src/modules/uploads/form-upload-stream.js')
  const { uploadFormS3Object } = await import('../src/modules/uploads/form-s3-upload.js')
  const size = 17 * 1024 * 1024 + 31
  const source = Readable.from((async function* () {
    for (let offset = 0; offset < size; offset += 64 * 1024) {
      yield Buffer.alloc(Math.min(64 * 1024, size - offset), 0x61)
    }
  })(), { objectMode: false })
  const expectedSha256 = createHash('sha256').update(Buffer.alloc(size, 0x61)).digest('hex')
  const upload = await prepareFormUpload({ stream: source, expected: BigInt(size), max: BigInt(size), declaredMimeType: 'text/plain', expectedSha256 })
  const config = {
    bucket: 'bucket', region: 'us-east-1', endpoint: `http://127.0.0.1:${port}`, forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'),
  }
  await uploadFormS3Object(config as any, { key: 'key', body: upload.body, mimeType: upload.mimeType, size: BigInt(size), signal: new AbortController().signal })
  upload.assertValidated()
  assert.deepEqual(lengths, [8 * 1024 * 1024, 8 * 1024 * 1024, 1024 * 1024 + 31])
}, 5000)

test('even multi-terabyte declarations do not cause whole-part buffering', async () => {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { uploadFormS3Object } = await import('../src/modules/uploads/form-s3-upload.js')
  let produced = 0
  const body = Readable.from((async function* () {
    while (true) { produced++; yield Buffer.alloc(64 * 1024) }
  })(), { objectMode: false, highWaterMark: 64 * 1024 })
  let partLength = 0
  let aborted = false
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: object) => {
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'large' }
    if (command instanceof UploadPartCommand) {
      const { Body, ContentLength } = command.input
      assert.ok(typeof ContentLength === 'number')
      assert.ok(Body instanceof Readable)
      partLength = ContentLength
      const first = await Body.iterator({ destroyOnReturn: false }).next()
      assert.ok(Buffer.isBuffer(first.value))
      assert.equal(first.value.length, 64 * 1024)
      throw new Error('stop after the first streamed chunk')
    }
    if (command instanceof AbortMultipartUploadCommand) { aborted = true; return {} }
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const config = {
    bucket: 'bucket', region: 'us-east-1', endpoint: 'http://127.0.0.1', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'),
  }
  const fiveTiB = 5n * 1024n * 1024n * 1024n * 1024n
  await assert.rejects(uploadFormS3Object(config as any, { key: 'key', body, mimeType: 'text/plain', size: fiveTiB, signal: new AbortController().signal }), /first streamed chunk/)
  body.destroy()
  assert.ok(partLength > 500 * 1024 * 1024)
  assert.ok(produced < 10, `buffered ${produced} chunks`)
  assert.equal(aborted, true)
}, 5000)

afterEach(() => { mock.restore() })
