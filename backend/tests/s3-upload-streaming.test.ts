import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { PassThrough, Readable, Writable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import { GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, PutObjectCommand, S3Client, S3ServiceException } from '@aws-sdk/client-s3'
import type { Response } from 'express'
import type { AuthRequest } from '../src/middleware/auth.middleware.js'
import type { streamS3File } from '../src/modules/s3/s3.service.js'

// The Prisma and AWS operations below are mocked; no services are used.
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  MAX_UPLOAD_BYTES: '4',
})

async function loadServices() {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const s3 = await import('../src/modules/s3/s3.service.js')
  const config = {
    bucket: 'test-bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'), quotaBytes: null, prefix: '9drive',
  }
  return { ...s3, prisma, config }
}

function mockDb(t: TestContext, delegate: object, method: string, replacement: Function) {
  // Prisma's Proxy synthesizes delegates via get(), not property descriptors.
  const original = Reflect.get(delegate, method)
  Reflect.set(delegate, method, replacement)
  t.after(() => { Reflect.set(delegate, method, original) })
}

class StreamResponse extends Writable {
  statusCode?: number
  headers = new Map<string, string>()
  chunks: Buffer[] = []

  status(code: number) { this.statusCode = code; return this }
  setHeader(name: string, value: string) { this.headers.set(name.toLowerCase(), value); return this }
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) { this.chunks.push(chunk); callback() }
}

const file = {
  connectedAccountId: 'account', providerFileId: 'test-key', mimeType: 'video/mp4', name: 'test.mp4',
} as Parameters<typeof streamS3File>[0]

test('buildS3ObjectKey fits providerFileId without splitting Unicode code points', async () => {
  const { buildS3ObjectKey } = await loadServices()
  const userId = '00000000-0000-4000-8000-000000000001'
  const fileId = '00000000-0000-4000-8000-000000000002'
  const parent = `9drive/📁/${userId}/${fileId}/`
  const config = { prefix: '/9drive/📁/' }
  assert.equal(buildS3ObjectKey(config, { userId, fileId, fileName: 'long/😀.mp4' }), `${parent}long-😀.mp4`)
  const key = buildS3ObjectKey(config, { userId, fileId, fileName: '😀'.repeat(150) + '.mp4' })
  assert.equal(Array.from(key).length, 191)
  assert.equal(key, parent + '😀'.repeat(191 - Array.from(parent).length))
  assert.throws(() => buildS3ObjectKey({ prefix: 'a'.repeat(191) }, { userId, fileId, fileName: 'test.mp4' }), /prefix is too long/)
})

test('measureS3Quota accepts an unsaved config and uses every LIST page', async (t) => {
  const { config, measureS3Quota, prisma, testS3Connection } = await loadServices()
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', () => assert.fail('must not load a persisted config'))
  mockDb(t, prisma.storageAccount, 'upsert', () => assert.fail('must not persist measured quota'))
  const tokens: Array<string | undefined> = []
  const send = t.mock.method(S3Client.prototype, 'send', async (command: HeadBucketCommand | ListObjectsV2Command) => {
    assert.equal(command.input.Bucket, config.bucket)
    if (command instanceof HeadBucketCommand) return {}
    const token = command.input.ContinuationToken
    tokens.push(token)
    return token ? { Contents: [{ Size: 5 }] } : { Contents: [{ Size: 2 }, { Size: 3 }], NextContinuationToken: 'next' }
  })

  const { prefix: _prefix, quotaBytes: _quotaBytes, ...connection } = config
  await testS3Connection(connection)
  assert.ok(send.mock.calls[0].arguments[0] instanceof HeadBucketCommand)
  const quota = await measureS3Quota({ ...connection, quotaBytes: 15n })
  assert.deepEqual(tokens, [undefined, 'next'])
  assert.deepEqual(quota, { totalBytes: 15n, usedBytes: 10n, availableBytes: 5n, lastSyncedAt: quota.lastSyncedAt })
  assert.ok(quota.lastSyncedAt instanceof Date)
})

for (const { name, upstreamStatus, contentRange, range, expectedStatus } of [
  { name: 'Filen 200 partial', upstreamStatus: 200, contentRange: 'bytes 3-5/10', range: 'bytes=3-5', expectedStatus: 206 },
  { name: 'standard 206 partial', upstreamStatus: 206, contentRange: 'bytes 3-5/10', range: 'bytes=3-5', expectedStatus: 206 },
  { name: 'full response', upstreamStatus: 200, expectedStatus: 200 },
  { name: 'ignored Range', upstreamStatus: 200, range: 'bytes=3-5', expectedStatus: 200 },
]) {
  test(`streamS3File serves ${name} with the proper headers and body`, async (t) => {
    const { config, prisma, streamS3File } = await loadServices()
    mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => config)
    t.mock.method(S3Client.prototype, 'send', async (command: GetObjectCommand) => {
      assert.ok(command instanceof GetObjectCommand)
      assert.deepEqual(command.input, { Bucket: config.bucket, Key: file.providerFileId, Range: range })
      return { $metadata: { httpStatusCode: upstreamStatus }, ContentRange: contentRange, ContentLength: 3, Body: Readable.from([Buffer.from('xyz')]) }
    })

    const res = new StreamResponse()
    await streamS3File(file, { range, res: res as unknown as Response, disposition: 'inline' })
    assert.equal(res.statusCode, expectedStatus)
    assert.equal(res.headers.get('content-range'), contentRange)
    assert.equal(res.headers.get('accept-ranges'), 'bytes')
    assert.equal(res.headers.get('content-length'), '3')
    assert.equal(res.headers.get('content-type'), 'video/mp4')
    assert.match(res.headers.get('content-disposition')!, /^inline;/)
    assert.equal(Buffer.concat(res.chunks).toString(), 'xyz')
    assert.ok(res.writableFinished)
  })
}

test('streamS3File stops reading from S3 when the downstream socket closes', async (t) => {
  const { config, prisma, streamS3File } = await loadServices()
  const upstream = new PassThrough()
  const res = new StreamResponse()
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => config)
  t.mock.method(S3Client.prototype, 'send', async () => {
    setImmediate(() => res.destroy())
    return { $metadata: { httpStatusCode: 200 }, Body: upstream }
  })

  await streamS3File(file, { res: res as unknown as Response })
  assert.ok(upstream.destroyed)
})

test('streamS3File surfaces a provider 416 as a range error', async (t) => {
  const { config, prisma, streamS3File } = await loadServices()
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => config)
  t.mock.method(S3Client.prototype, 'send', async () => {
    throw new S3ServiceException({ name: 'InvalidRange', $fault: 'client', $metadata: { httpStatusCode: 416 } })
  })

  await assert.rejects(streamS3File(file, { range: 'bytes=99-', res: new StreamResponse() as unknown as Response }), {
    status: 416, code: 'S3_RANGE_NOT_SATISFIABLE',
  })
})

async function multipartUpload(files: Array<{ name: string; body: string; declaredSize: number }>, closeMultipart = true) {
  const { handleUpload } = await import('../src/modules/uploads/upload.routes.js')
  const boundary = 's3-test-boundary'
  const meta = files.map(({ name, body, declaredSize }, index) => ({ sha256: createHash('sha256').update(body).digest('hex'), allowDuplicate: true, fieldName: `file-${index}`, fileName: name, mimeType: 'text/plain', sizeBytes: declaredSize }))
  const metaPart = `--${boundary}\r\nContent-Disposition: form-data; name="filesMeta"\r\n\r\n${JSON.stringify(meta)}\r\n`
  const fileParts = files.map(({ name, body }, index) => `--${boundary}\r\nContent-Disposition: form-data; name="file-${index}"; filename="${name}"\r\nContent-Type: text/plain\r\n\r\n${body}\r\n`)
  const closing = closeMultipart ? `--${boundary}--\r\n` : ''
  const req = Object.assign(Readable.from([Buffer.from(metaPart + fileParts.join('') + closing)]), {
    complete: true, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, user: { id: 'test-user' },
  })
  return new Promise<{ status: number; payload: { files?: unknown[]; failed: Array<{ code: string }> } }>((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code: number) { this.statusCode = code; return this },
      json(payload: { files?: unknown[]; failed: Array<{ code: string }> }) { resolve({ status: this.statusCode, payload }) },
    }
    handleUpload(req as unknown as AuthRequest, res as unknown as Response, reject).catch(reject)
  })
}

async function mockMultipartS3(t: TestContext, quotaBytes: bigint | null) {
  const { config, prisma } = await loadServices()
  const storageAccount = quotaBytes === null ? null : { totalBytes: quotaBytes, availableBytes: quotaBytes, lastSyncedAt: new Date() }
  const account = { id: 'account', provider: 's3', storageAccount, s3StorageConfig: { status: 'active', quotaBytes } }
  mockDb(t, prisma.connectedAccount, 'findMany', async () => [account])
  mockDb(t, prisma.uploadRoutingPolicy, 'upsert', async () => ({ mode: 'most_available' }))
  mockDb(t, prisma.uploadSession, 'create', async () => ({ id: 'session' }))
  mockDb(t, prisma.uploadSession, 'update', async () => ({}))
  mockDb(t, prisma.uploadSession, 'updateMany', async () => ({ count: 1 }))
  mockDb(t, prisma, '$transaction', async (run: Function) => run(prisma))
  if (quotaBytes !== null) {
    mockDb(t, prisma.uploadSession, 'groupBy', async () => [])
    mockDb(t, prisma.compressionObject, 'aggregate', async () => ({ _sum: { bytes: 0n } }))
    mockDb(t, prisma.uploadSession, 'aggregate', async () => ({ _sum: { sizeBytes: 0n } }))
    mockDb(t, prisma, '$queryRaw', async () => [storageAccount])
    mockDb(t, prisma.storageAccount, 'findUnique', async () => storageAccount)
    mockDb(t, prisma.storageAccount, 'findUniqueOrThrow', async () => storageAccount)
    mockDb(t, prisma.storageAccount, 'updateMany', async () => ({ count: 1 }))
  }
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ ...config, quotaBytes }))
  const files = new Map<string, any>()
  mockDb(t, prisma.file, 'create', async ({ data }: { data: { name: string } }) => {
    const file = { checksum: null, ...data, id: data.name }
    files.set(file.id, file)
    return file
  })
  mockDb(t, prisma.file, 'update', async ({ where, data }: any) => {
    const file = { ...files.get(where.id), ...data }
    files.set(where.id, file)
    return file
  })
  mockDb(t, prisma.storageAccount, 'upsert', async () => ({}))
}

test('multipart uploads do not pre-scan uncapped buckets and refresh only once after successful writes', async (t) => {
  await mockMultipartS3(t, null)
  const calls: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: PutObjectCommand | ListObjectsV2Command) => {
    if (command instanceof PutObjectCommand) calls.push('PUT ' + command.input.Key?.split('/').at(-1))
    else if (command instanceof ListObjectsV2Command) calls.push('LIST')
    else assert.fail('Unexpected S3 command')
    return {}
  })

  const { status, payload } = await multipartUpload([
    { name: 'first.txt', body: 'one', declaredSize: 3 },
    { name: 'exact-max.txt', body: 'four', declaredSize: 4 },
    { name: 'mismatch.txt', body: 'two', declaredSize: 2 },
    { name: 'over-max.txt', body: 'five+', declaredSize: 4 },
  ])
  assert.equal(status, 201)
  assert.equal(payload.files?.length, 2)
  const { thumbnailVersion } = await import('../src/modules/media/version.js')
  for (const file of payload.files as any[]) {
    assert.equal(file.thumbnailVersion, thumbnailVersion({ ...file, sizeBytes: BigInt(file.sizeBytes) }))
    assert.notEqual(file.providerFileId, 'pending')
  }
  assert.deepEqual(payload.failed.map(({ code }) => code).sort(), ['UPLOAD_SIZE_MISMATCH', 'UPLOAD_TOO_LARGE'])
  // The response does not wait for the quota refresh.
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls.at(-1), 'LIST')
  assert.deepEqual(calls.slice(0, -1).sort(), ['PUT exact-max.txt', 'PUT first.txt'])
})

test('multipart parser errors still trigger the uncapped quota refresh for completed writes', async (t) => {
  await mockMultipartS3(t, null)
  const calls: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: PutObjectCommand | ListObjectsV2Command) => {
    calls.push(command instanceof PutObjectCommand ? `PUT ${command.input.Key?.split('/').at(-1)}` : 'LIST')
    return {}
  })
  await assert.rejects(multipartUpload([
    { name: 'complete.txt', body: 'one', declaredSize: 3 },
    { name: 'partial.txt', body: 'two', declaredSize: 3 },
  ], false), /Unexpected end of form/)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.deepEqual(calls, ['PUT complete.txt', 'LIST'])
})

test('a capped bucket refreshes after each write without waiting for later writes', { timeout: 3000 }, async (t) => {
  await mockMultipartS3(t, 100n)
  let release!: () => void
  const waitForList = new Promise<void>((resolve) => { release = resolve })
  let lists = 0
  t.mock.method(S3Client.prototype, 'send', async (command: PutObjectCommand | ListObjectsV2Command) => {
    if (command instanceof PutObjectCommand && command.input.Key?.endsWith('second.txt')) await waitForList
    if (command instanceof ListObjectsV2Command) { lists++; release() }
    return {}
  })
  const { status } = await multipartUpload([
    { name: 'first.txt', body: 'one', declaredSize: 3 },
    { name: 'second.txt', body: 'two', declaredSize: 3 },
  ])
  assert.equal(status, 201)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(lists, 2)
})

test('multipart upload still refreshes a stale capped bucket before admitting writes', async (t) => {
  const { config, prisma } = await loadServices()
  let storageAccount = { totalBytes: 5n, usedBytes: 0n, availableBytes: 5n, lastSyncedAt: new Date(0) }
  mockDb(t, prisma.connectedAccount, 'findMany', async () => [
    { id: 'account', provider: 's3', storageAccount, s3StorageConfig: { status: 'active', quotaBytes: 5n } },
  ])
  mockDb(t, prisma.uploadSession, 'groupBy', async () => [])
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ ...config, quotaBytes: 5n }))
  mockDb(t, prisma.storageAccount, 'findUnique', async () => storageAccount)
  mockDb(t, prisma.storageAccount, 'findUniqueOrThrow', async () => storageAccount)
  mockDb(t, prisma.storageAccount, 'updateMany', async ({ data }: { data: typeof storageAccount }) => { storageAccount = data; return { count: 1 } })
  const send = t.mock.method(S3Client.prototype, 'send', async (command: ListObjectsV2Command) => {
    assert.ok(command instanceof ListObjectsV2Command)
    return { Contents: [{ Size: 4 }] }
  })

  const { status, payload } = await multipartUpload([{ name: 'too-much.txt', body: 'abc', declaredSize: 3 }])
  assert.equal(status, 400)
  assert.equal(payload.failed[0].code, 'NO_ACCOUNT_WITH_ENOUGH_SPACE')
  assert.equal(send.mock.callCount(), 1)
})

test('a stale capped LIST cannot overwrite a later upload commit', async t => {
  const { config, prisma, syncS3Quota } = await loadServices()
  let storage = { totalBytes: 100n, usedBytes: 0n, availableBytes: 100n, updatedAt: new Date(0) }
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({ ...config, quotaBytes: 100n }))
  mockDb(t, prisma.storageAccount, 'findUnique', async () => storage)
  mockDb(t, prisma.storageAccount, 'findUniqueOrThrow', async () => storage)
  const update = t.mock.fn(async ({ where, data }: { where: typeof storage; data: typeof storage }) => {
    if (where.usedBytes !== storage.usedBytes || where.availableBytes !== storage.availableBytes) return { count: 0 }
    storage = data
    return { count: 1 }
  })
  mockDb(t, prisma.storageAccount, 'updateMany', update)
  t.mock.method(S3Client.prototype, 'send', async (cmd: ListObjectsV2Command) => {
    assert.ok(cmd instanceof ListObjectsV2Command)
    storage = { ...storage, usedBytes: 60n, availableBytes: 40n }
    return { Contents: [] }
  })
  assert.equal((await syncS3Quota('account')).availableBytes, 40n)
  assert.equal(update.mock.callCount(), 1)
})
