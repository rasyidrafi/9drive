import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const s3 = require('../src/modules/compression/s3.js') as typeof import('../src/modules/compression/s3.js')

const CHUNK_BYTES = 16 * 1024 * 1024
const CONFIG = {
  connectedAccountId: 'account',
  bucket: 'test-bucket',
  prefix: 'drive',
  region: 'us-east-1',
  accessKeyIdEncrypted: encryptText('fixture-access'),
  secretAccessKeyEncrypted: encryptText('fixture-secret'),
  quotaBytes: null,
}

const source = {
  id: 'source-file',
  userId: 'owner',
  connectedAccountId: 'account',
  connectedAccount: { id: 'account', userId: 'owner', provider: 's3' },
} as unknown as Parameters<typeof s3.begin>[0]

function mockConfig(config = CONFIG) {
  const calls: object[] = []
  const original = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: { where: object }) => {
    calls.push(where)
    return config
  })
  onTestFinished(() => { Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', original) })
  return calls
}

function failure(name: string, status: number) {
  return new S3ServiceException({ name, $fault: status >= 500 ? 'server' : 'client', $metadata: { httpStatusCode: status } })
}

function session(overrides: Partial<{ id: string; upload: string; offset: string; parts: string[] }> = {}) {
  return { id: 'planned-key', upload: 'upload-1', offset: '0', parts: [], ...overrides }
}

test('planId creates unique S3 keys under the owner file prefix', async () => {
  const lookups = mockConfig()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('planning must not call S3'))
  const first = await s3.planId(source, 'image/webp')
  const second = await s3.planId(source, 'video/mp4')
  assert.notEqual(first, second)
  assert.match(first, /^drive\/owner\/source-file\/\.compression-[0-9a-f-]+\.webp$/)
  assert.match(second, /^drive\/owner\/source-file\/\.compression-[0-9a-f-]+\.mp4$/)
  assert.ok(Array.from(first).length <= 191)
  assert.equal(send.mock.calls.length, 0)
  assert.deepEqual(lookups, [
    { connectedAccountId: 'account', userId: 'owner', status: 'active' },
    { connectedAccountId: 'account', userId: 'owner', status: 'active' },
  ])
})

test('begin and append upload 16 MiB parts and finalize on the last chunk', async () => {
  mockConfig()
  const full = Buffer.alloc(CHUNK_BYTES, 7)
  const last = Buffer.from('tail-bytes')
  const total = BigInt(full.length + last.length)
  const mime = 'image/webp'
  const id = 'drive/owner/source-file/.compression-test.webp'
  const calls: string[] = []

  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: CreateMultipartUploadCommand | UploadPartCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof CreateMultipartUploadCommand) {
      calls.push('create')
      assert.deepEqual(command.input, { Bucket: 'test-bucket', Key: id, ContentType: mime })
      return { UploadId: 'upload-1' }
    }
    if (command instanceof UploadPartCommand) {
      calls.push(`part-${command.input.PartNumber}`)
      assert.equal(command.input.Bucket, 'test-bucket')
      assert.equal(command.input.Key, id)
      assert.equal(command.input.UploadId, 'upload-1')
      if (command.input.PartNumber === 1) {
        assert.equal(command.input.ContentLength, CHUNK_BYTES)
        assert.equal(command.input.Body, full)
      } else {
        assert.equal(command.input.ContentLength, last.length)
        assert.deepEqual(command.input.Body, last)
      }
      return { ETag: `"etag-${command.input.PartNumber}"` }
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    calls.push('complete')
    assert.deepEqual(command.input, {
      Bucket: 'test-bucket',
      Key: id,
      UploadId: 'upload-1',
      IfNoneMatch: '*',
      MultipartUpload: { Parts: [
        { ETag: '"etag-1"', PartNumber: 1 },
        { ETag: '"etag-2"', PartNumber: 2 },
      ] },
    })
    return {}
  })

  const started = await s3.begin(source, { id, size: total, mime })
  assert.deepEqual(started, { id, upload: 'upload-1', offset: '0', parts: [] })
  const first = await s3.append(source, { state: started, chunk: full, total, mime })
  assert.deepEqual(first, { id, upload: 'upload-1', offset: String(full.length), parts: ['"etag-1"'] })
  const completed = await s3.append(source, { state: first, chunk: last, total, mime })
  assert.deepEqual(completed, { id, upload: 'upload-1', offset: String(total), parts: ['"etag-1"', '"etag-2"'] })
  const noop = await s3.append(source, { state: completed, chunk: Buffer.alloc(0), total, mime })
  assert.deepEqual(noop, completed)
  assert.deepEqual(calls, ['create', 'part-1', 'part-2', 'complete'])
})

test('multipart completion handles an output larger than five GiB without buffering it', async () => {
  mockConfig()
  const previousParts = 320
  const offset = BigInt(previousParts) * BigInt(CHUNK_BYTES)
  const parts = Array.from({ length: previousParts }, (_, index) => `"etag-${index + 1}"`)
  const chunk = Buffer.from('tail')
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: UploadPartCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof UploadPartCommand) {
      assert.equal(command.input.PartNumber, previousParts + 1)
      assert.equal(command.input.Body, chunk)
      return { ETag: '"last"' }
    }
    assert.ok(command instanceof CompleteMultipartUploadCommand)
    assert.equal(command.input.MultipartUpload?.Parts?.length, previousParts + 1)
    return {}
  })
  const result = await s3.append(source, {
    state: session({ offset: String(offset), parts }), chunk, total: offset + BigInt(chunk.length), mime: 'video/mp4',
  })
  assert.equal(result.offset, String(offset + BigInt(chunk.length)))
  assert.equal(result.parts.at(-1), '"last"')
})

test('append retries the same part after a lost upload response without duplicating state', async () => {
  mockConfig()
  const firstChunk = Buffer.alloc(CHUNK_BYTES, 1)
  const lastChunk = Buffer.from('end')
  const total = BigInt(firstChunk.length + lastChunk.length)
  const mime = 'video/mp4'
  const state = session()
  let partOneAttempts = 0

  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: UploadPartCommand | CompleteMultipartUploadCommand) => {
    if (command instanceof UploadPartCommand) {
      if (command.input.PartNumber === 1) {
        partOneAttempts += 1
        assert.equal(command.input.Body, firstChunk)
        if (partOneAttempts === 1) throw Object.assign(new Error('upload reply lost'), { name: 'TimeoutError', $metadata: { httpStatusCode: 500 } })
        return { ETag: '"retry-etag-1"' }
      }
      assert.equal(command.input.PartNumber, 2)
      return { ETag: '"etag-2"' }
    }
    assert.deepEqual(command.input.MultipartUpload?.Parts, [
      { ETag: '"retry-etag-1"', PartNumber: 1 },
      { ETag: '"etag-2"', PartNumber: 2 },
    ])
    return {}
  })

  await assert.rejects(s3.append(source, { state, chunk: firstChunk, total, mime }), /upload reply lost/)
  const progressed = await s3.append(source, { state, chunk: firstChunk, total, mime })
  assert.deepEqual(progressed, { ...state, offset: String(firstChunk.length), parts: ['"retry-etag-1"'] })
  const completed = await s3.append(source, { state: progressed, chunk: lastChunk, total, mime })
  assert.deepEqual(completed, { ...state, offset: String(total), parts: ['"retry-etag-1"', '"etag-2"'] })
  assert.equal(partOneAttempts, 2)
})

test('append reconciles a lost final complete response by checking the object', async () => {
  mockConfig()
  const firstChunk = Buffer.alloc(CHUNK_BYTES, 2)
  const lastChunk = Buffer.from('tail')
  const total = BigInt(firstChunk.length + lastChunk.length)
  const mime = 'image/webp'
  const id = 'drive/owner/source-file/.compression-complete.webp'
  const state = session({ id, parts: ['"etag-1"'], offset: String(CHUNK_BYTES) })
  const calls: string[] = []

  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: UploadPartCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
    if (command instanceof UploadPartCommand) {
      calls.push('upload')
      assert.equal(command.input.PartNumber, 2)
      return { ETag: '"etag-2"' }
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      calls.push('complete')
      throw failure('InternalError', 500)
    }
    assert.ok(command instanceof HeadObjectCommand)
    calls.push('head')
    assert.deepEqual(command.input, { Bucket: 'test-bucket', Key: id })
    return { ContentLength: Number(total), ContentType: mime, ETag: '"object-etag"' }
  })

  const completed = await s3.append(source, { state, chunk: lastChunk, total, mime })
  assert.deepEqual(completed, { ...state, offset: String(total), parts: ['"etag-1"', '"etag-2"'] })
  assert.deepEqual(calls, ['upload', 'complete', 'head'])
})

test('append retry after a lost complete response reconciles NoSuchUpload against the finished object', async () => {
  mockConfig()
  const lastChunk = Buffer.from('tail')
  const total = BigInt(CHUNK_BYTES + lastChunk.length)
  const mime = 'video/mp4'
  const id = 'drive/owner/source-file/.compression-retry.mp4'
  const state = session({ id, parts: ['"etag-1"'], offset: String(CHUNK_BYTES) })
  const calls: string[] = []
  let retrying = false

  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: UploadPartCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
    if (command instanceof UploadPartCommand) {
      calls.push(retrying ? 'retry-upload' : 'upload')
      if (retrying) throw failure('NoSuchUpload', 404)
      return { ETag: '"etag-2"' }
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      if (retrying) return assert.fail('must not complete a finished upload')
      calls.push('complete')
      throw Object.assign(new Error('completion reply lost'), { name: 'TimeoutError', $metadata: { httpStatusCode: 500 } })
    }
    assert.ok(command instanceof HeadObjectCommand)
    calls.push(retrying ? 'retry-head' : 'head')
    if (!retrying) throw failure('NotFound', 404)
    return { ContentLength: Number(total), ContentType: mime, ETag: '"finished-object"' }
  })

  await assert.rejects(s3.append(source, { state, chunk: lastChunk, total, mime }), /completion reply lost/)
  assert.deepEqual(calls, ['upload', 'complete', 'head'])

  // The upload ID is gone after the first completion succeeded remotely; reconcile via HeadObject.
  retrying = true
  const completed = await s3.append(source, { state, chunk: lastChunk, total, mime })
  assert.deepEqual(completed, { ...state, offset: String(total), parts: ['"etag-1"', '"finished-object"'] })
  assert.deepEqual(calls, ['upload', 'complete', 'head', 'retry-upload', 'retry-head'])
})

test('append does not reconcile a failed completion against a substituted object', async () => {
  mockConfig()
  const chunk = Buffer.from('tiny')
  const total = BigInt(chunk.length)
  const mime = 'image/webp'
  let headMode: 'wrongSize' | 'wrongMime' = 'wrongSize'
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: UploadPartCommand | CompleteMultipartUploadCommand | HeadObjectCommand) => {
    if (command instanceof UploadPartCommand) return { ETag: '"etag-1"' }
    if (command instanceof CompleteMultipartUploadCommand) {
      throw Object.assign(new Error('completion reply lost'), { name: 'TimeoutError', $metadata: { httpStatusCode: 500 } })
    }
    assert.ok(command instanceof HeadObjectCommand)
    return headMode === 'wrongSize'
      ? { ContentLength: Number(total) + 1, ContentType: mime, ETag: '"other"' }
      : { ContentLength: Number(total), ContentType: 'video/mp4', ETag: '"other"' }
  })

  const state = session()
  await assert.rejects(s3.append(source, { state, chunk, total, mime }), /completion reply lost/)
  headMode = 'wrongMime'
  await assert.rejects(s3.append(source, { state, chunk, total, mime }), /completion reply lost/)
})

test('append rejects chunk sizes other than 16 MiB or the final remainder before calling S3', async () => {
  mockConfig()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('invalid chunks must not reach S3'))
  const total = BigInt(CHUNK_BYTES * 2)
  const state = session()
  await assert.rejects(s3.append(source, { state, chunk: Buffer.alloc(CHUNK_BYTES - 1), total, mime: 'image/webp' }), /16 MiB/)
  await assert.rejects(s3.append(source, { state, chunk: Buffer.alloc(CHUNK_BYTES + 1), total, mime: 'image/webp' }), /16 MiB/)
  await assert.rejects(s3.append(source, { state, chunk: Buffer.alloc(10), total: 20n, mime: 'image/webp' }), /16 MiB/)
  await assert.rejects(s3.append(source, { state: { ...state, parts: ['"extra"'] }, chunk: Buffer.alloc(CHUNK_BYTES), total, mime: 'image/webp' }), /part list/)
  await assert.rejects(s3.append(source, { state, chunk: Buffer.alloc(1), total: BigInt(CHUNK_BYTES) * 10_001n, mime: 'image/webp' }), /part limit/)
  assert.equal(send.mock.calls.length, 0)
})

test('inspect maps metadata and only reports null for missing objects', async () => {
  const lookups = mockConfig()
  let mode: 'found' | 'missingThrown' | 'missingResponse' | 'forbidden' | 'etagFallback' = 'found'
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand) => {
    assert.ok(command instanceof HeadObjectCommand)
    assert.equal(command.input.Bucket, 'test-bucket')
    if (mode === 'missingThrown') throw failure('NotFound', 404)
    if (mode === 'missingResponse') return { $metadata: { httpStatusCode: 404 } }
    if (mode === 'forbidden') throw failure('AccessDenied', 403)
    if (mode === 'etagFallback') return { ContentLength: 3, ContentType: 'video/mp4', ETag: '"etag-only"' }
    return { ContentLength: 123, ContentType: 'image/webp', ETag: '"etag-1"', ChecksumSHA256: 'sha256-fixture' }
  })

  assert.deepEqual(await s3.inspect(source, 'key-a'), {
    id: 'key-a', size: 123n, mimeType: 'image/webp', checksum: 'sha256-fixture', etag: '"etag-1"',
  })
  mode = 'etagFallback'
  assert.deepEqual(await s3.inspect(source, 'key-b'), {
    id: 'key-b', size: 3n, mimeType: 'video/mp4', checksum: '"etag-only"', etag: '"etag-only"',
  })
  mode = 'missingThrown'
  assert.equal(await s3.inspect(source, 'key-c'), null)
  mode = 'missingResponse'
  assert.equal(await s3.inspect(source, 'key-d'), null)
  mode = 'forbidden'
  await assert.rejects(s3.inspect(source, 'key-e'), (error: unknown) => {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } }
    assert.equal(failure.name, 'AccessDenied')
    assert.equal(failure.$metadata?.httpStatusCode, 403)
    return true
  })
  assert.equal(lookups.length, 5)
})

test('read sends an inclusive conditional range and returns the body stream', async () => {
  mockConfig()
  let seenRange: string | undefined
  let seenIfMatch: string | undefined
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: GetObjectCommand) => {
    assert.ok(command instanceof GetObjectCommand)
    seenRange = command.input.Range
    seenIfMatch = command.input.IfMatch
    assert.deepEqual(command.input, { Bucket: 'test-bucket', Key: 'object-key', Range: 'bytes=5-9', IfMatch: '"etag-1"' })
    return {
      $metadata: { httpStatusCode: 206 },
      ContentRange: 'bytes 5-9/20',
      ContentLength: 5,
      Body: Readable.from([Buffer.from('abcde')]),
    }
  })

  const body = await s3.read(source, { id: 'object-key', start: 5n, end: 9n, etag: '"etag-1"' })
  let text = ''
  for await (const chunk of body) text += chunk
  assert.equal(text, 'abcde')
  assert.equal(seenRange, 'bytes=5-9')
  assert.equal(seenIfMatch, '"etag-1"')
})

test('read rejects conditional or range failures and invalid bounds', async () => {
  mockConfig()
  let mode: 'preconditionResponse' | 'badRange' | 'badLength' = 'preconditionResponse'
  const bodies: Readable[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async () => {
    const Body = Readable.from([Buffer.from('abcdefghij')])
    bodies.push(Body)
    if (mode === 'preconditionResponse') return { $metadata: { httpStatusCode: 412 }, Body }
    if (mode === 'badRange') return { $metadata: { httpStatusCode: 206 }, ContentRange: 'bytes 0-4/10', ContentLength: 5, Body }
    return { $metadata: { httpStatusCode: 200 }, ContentLength: 10, Body }
  })

  await assert.rejects(s3.read(source, { id: 'key', start: 5n, end: 9n, etag: '"etag"' }), (error: unknown) => {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } }
    assert.equal(failure.name, 'PreconditionFailed')
    assert.equal(failure.$metadata?.httpStatusCode, 412)
    return true
  })
  mode = 'badRange'
  await assert.rejects(s3.read(source, { id: 'key', start: 5n, end: 9n, etag: '"etag"' }), /unexpected byte range/)
  mode = 'badLength'
  await assert.rejects(s3.read(source, { id: 'key', start: 5n, end: 9n, etag: '"etag"' }), /unexpected content length/)
  await assert.rejects(s3.read(source, { id: 'key', start: 9n, end: 5n, etag: '"etag"' }), /byte range is invalid/)
  await assert.rejects(s3.read(source, { id: 'key', start: 0n, end: 5n, etag: '' }), /requires an ETag/)
  assert.equal(bodies.length, 3)
  assert.ok(bodies.every(body => body.destroyed))
})

test('read keeps the shared S3 client leased until cancellation and retires it on early close', async () => {
  mockConfig()
  const clients: S3Client[] = []
  const destroyed: S3Client[] = []
  const destroyClient = S3Client.prototype.destroy
  spyOn(S3Client.prototype, 'destroy').mockImplementation(function (this: S3Client) {
    destroyed.push(this)
    destroyClient.call(this)
  })
  spyOn(S3Client.prototype, 'send').mockImplementation(async function (this: S3Client, command: GetObjectCommand | HeadObjectCommand) {
    clients.push(this)
    if (command instanceof GetObjectCommand) {
      return { ContentRange: 'bytes 0-0/1', ContentLength: 1, Body: new Readable({ read() {} }) }
    }
    assert.ok(command instanceof HeadObjectCommand)
    return { ContentLength: 1, ETag: '"etag"' }
  })

  const body = await s3.read(source, { id: 'key', start: 0n, end: 0n, etag: '"etag"' })
  await s3.inspect(source, 'key')
  assert.equal(clients[0], clients[1])
  assert.deepEqual(destroyed, [])

  const closed = once(body, 'close')
  body.destroy()
  await closed
  assert.deepEqual(destroyed, [clients[0]])
  await s3.inspect(source, 'key')
  assert.notEqual(clients[2], clients[0])
})

test('remove is conditional and idempotent while preserving ETag mismatches', async () => {
  mockConfig()
  let mode: 'deleted' | 'missingThrown' | 'missingResponse' | 'mismatch' = 'deleted'
  const inputs: unknown[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: DeleteObjectCommand) => {
    assert.ok(command instanceof DeleteObjectCommand)
    inputs.push(command.input)
    if (mode === 'missingThrown') throw failure('NoSuchKey', 404)
    if (mode === 'missingResponse') return { $metadata: { httpStatusCode: 404 } }
    if (mode === 'mismatch') throw failure('PreconditionFailed', 412)
    return { $metadata: { httpStatusCode: 204 } }
  })

  await s3.remove(source, { id: 'object-key', etag: '"etag-1"' })
  assert.deepEqual(inputs[0], { Bucket: 'test-bucket', Key: 'object-key', IfMatch: '"etag-1"' })
  mode = 'missingThrown'
  await s3.remove(source, { id: 'object-key', etag: '"etag-1"' })
  mode = 'missingResponse'
  await s3.remove(source, { id: 'object-key', etag: '"etag-1"' })
  mode = 'mismatch'
  await assert.rejects(s3.remove(source, { id: 'object-key', etag: '"etag-1"' }), (error: unknown) => {
    const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } }
    assert.equal(failure.name, 'PreconditionFailed')
    assert.equal(failure.$metadata?.httpStatusCode, 412)
    return true
  })
  await assert.rejects(s3.remove(source, { id: 'object-key', etag: '' }), /requires an ETag/)
  assert.equal(inputs.length, 4)
  assert.ok(inputs.every(input => (input as { IfMatch?: string }).IfMatch === '"etag-1"'))
})

test('abort cancels only the multipart upload and ignores an already completed upload', async () => {
  mockConfig()
  let mode: 'aborted' | 'gone' | 'transient' = 'aborted'
  const commands: string[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: AbortMultipartUploadCommand | DeleteObjectCommand) => {
    if (command instanceof DeleteObjectCommand) assert.fail('abort must never delete an object')
    assert.ok(command instanceof AbortMultipartUploadCommand)
    commands.push('abort')
    assert.deepEqual(command.input, { Bucket: 'test-bucket', Key: 'planned-key', UploadId: 'upload-1' })
    if (mode === 'gone') throw failure('NoSuchUpload', 404)
    if (mode === 'transient') throw failure('InternalError', 500)
    return { $metadata: { httpStatusCode: 204 } }
  })

  await s3.abort(source, session())
  mode = 'gone'
  await s3.abort(source, session())
  mode = 'transient'
  await assert.rejects(s3.abort(source, session()), (error: unknown) => {
    assert.equal((error as { name?: string }).name, 'InternalError')
    return true
  })
  await s3.abort(source, session({ upload: '' }))
  assert.equal(commands.length, 3)
})

test('promote is a no-op for S3 and performs no provider or config calls', async () => {
  const lookups = mockConfig()
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('promote must not call S3'))
  await s3.promote(source, { id: 'planned-key', name: 'renamed.webp', etag: '"etag"' })
  await s3.promote(source, { id: 'planned-key', name: 'another.webp', etag: '"etag"' })
  assert.equal(send.mock.calls.length, 0)
  assert.equal(lookups.length, 0)
})

afterEach(() => { mock.restore() })

const { directTransfer } = require('../src/modules/compression/direct.js') as typeof import('../src/modules/compression/direct.js')
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')

function directJob() {
  const file = { ...source, connectedAccount: { ...source.connectedAccount, status: 'connected' },
    provider: 's3', providerFileId: 'original', sizeBytes: 1000n, mimeType: 'image/png', status: 'active', checksum: null }
  return { id: 'job', workerId: 'worker', leaseHash: 'hash', leaseExpiresAt: new Date(Date.now() + 120_000),
    status: 'leased', userId: 'owner', originalBytes: file.sizeBytes, sourceVersion: sourceVersion(file), file,
    objectId: 'planned-key', outputBytes: 10n, outputMime: 'image/webp', sourceEtag: 'version' } as unknown as Parameters<typeof directTransfer>[0]
}

function replaceMethod(target: object, key: string, replacement: unknown) {
  const original = Reflect.get(target, key)
  Reflect.set(target, key, replacement)
  onTestFinished(() => { Reflect.set(target, key, original) })
}

test('direct storage pins source version and limits upload to the next staging part on the configured host', async () => {
  mockConfig()
  const job = directJob()
  const request = { action: 'input' } as const
  assert.deepEqual(await directTransfer({ ...job, file: { ...job.file, provider: 'google_drive' } }, request), { direct: false })
  replaceMethod(prisma.compressionJob, 'updateMany', async () => ({ count: 1 }))
  replaceMethod(prisma.compressionObject, 'findFirst', async () => ({ objectId: 'planned-key', bytes: 10n, session: encryptText(JSON.stringify(session())) }))
  spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 1000, ETag: 'version' }
    if (command instanceof ListPartsCommand) return { Parts: [{ PartNumber: 1, ETag: 'part', Size: 9 }] }
    assert.fail('unexpected provider operation')
  })
  const input = await directTransfer(job, request)
  assert.ok('url' in input && 'etag' in input && input.etag === 'version')
  const get = new URL(input.url)
  assert.equal(get.pathname, '/original')
  assert.match(get.searchParams.get('X-Amz-SignedHeaders') ?? '', /if-match/)
  assert.ok(Number(get.searchParams.get('X-Amz-Expires')) <= 90)
  const part = await directTransfer(job, { action: 'part', offset: '0' })
  assert.ok('url' in part && typeof part.url === 'string')
  const put = new URL(part.url)
  assert.equal(put.pathname, '/planned-key')
  assert.equal(put.searchParams.get('partNumber'), '1')
  assert.equal(put.searchParams.get('uploadId'), 'upload-1')
  assert.match(put.searchParams.get('X-Amz-SignedHeaders') ?? '', /content-length/)
  await assert.rejects(directTransfer(job, { action: 'part', offset: '1' }))
  await assert.rejects(directTransfer({ ...job, leaseExpiresAt: new Date(0) }, request))
  assert.deepEqual(await directTransfer(job, { action: 'ack', offset: '0' }), { direct: false })
})


test('direct S3 ack completes only verified parts and journals the final object under lease', async () => {
  mockConfig()
  const job = directJob()
  const events: string[] = []
  replaceMethod(prisma.compressionObject, 'findFirst', async () => ({ objectId: 'planned-key', bytes: 10n, session: encryptText(JSON.stringify(session())) }))
  replaceMethod(prisma, '$transaction', async (run: (tx: object) => Promise<unknown>) => run({
    compressionJob: { findFirst: async () => { events.push('lease'); return job } },
    compressionObject: { updateMany: async ({ data }: { data: { etag: string } }) => { events.push(data.etag); return { count: 1 } } },
  }))
  spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof ListPartsCommand) return { Parts: [{ PartNumber: 1, ETag: 'part', Size: 10 }] }
    if (command instanceof CompleteMultipartUploadCommand) {
      assert.equal(command.input.IfNoneMatch, '*')
      assert.deepEqual(command.input.MultipartUpload?.Parts, [{ PartNumber: 1, ETag: 'part' }])
      events.push('complete')
      return {}
    }
    if (command instanceof HeadObjectCommand) return { ContentLength: 10, ETag: 'final', ContentType: 'image/webp' }
    assert.fail('unexpected provider operation')
  })
  assert.deepEqual(await directTransfer(job, { action: 'ack', offset: '0' }), { offset: '10' })
  assert.deepEqual(events, ['complete', 'lease', 'final'])
})

test('media and processing tickets bind the requested range and revision without fetching the object', async () => {
  const { signedInput } = await import('../src/modules/workers/signed-input.js')
  mockConfig()
  const job = directJob()
  const grant = { file: job.file, leaseExpiresAt: job.leaseExpiresAt, range: 'bytes=2-5', etag: 'revision' }
  spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('signing must not download'))
  const ticket = await signedInput(grant)
  assert.ok(ticket)
  const url = new URL(ticket.url)
  assert.equal(url.pathname, '/original')
  assert.equal(ticket.etag, 'revision')
  assert.deepEqual(url.searchParams.get('X-Amz-SignedHeaders')?.split(';'), ['host','if-match','range'])
  assert.equal(await signedInput({ ...grant, leaseExpiresAt: new Date(0) }), null)
  assert.equal(await signedInput({ ...grant, file: { ...grant.file, provider: 'google_drive' } }), null)
})

test('publication only recovers a vanished S3 tag from exact, unchanged, digest-matching bytes', async () => {
  const { inspectVersion } = await import('../src/modules/compression/provider.js')
  const { createHash } = await import('node:crypto')
  mockConfig()
  const file = { ...source, provider: 's3', connectedAccount: { ...source.connectedAccount, status: 'connected' } }
  const expected = { id: 'item', size: 3n, etag: `"${createHash('md5').update('abc').digest('hex')}"`,
    sha256: createHash('sha256').update('abc').digest('hex') }
  let body = 'abc', tag = '""', changed = false, reads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand | GetObjectCommand) => {
    if (command instanceof HeadObjectCommand) return { ETag: tag, ContentLength: 3, LastModified: new Date(changed ? reads : 0) }
    reads++
    assert.ok([expected.etag, '""'].includes(command.input.IfMatch ?? ''))
    return { Body: Readable.from([Buffer.from(body)]), ContentLength: 3 }
  })
  const recovered = await inspectVersion(file, expected)
  assert.equal(recovered?.etag, expected.etag)
  assert.equal(recovered?.verifiedSha256, expected.sha256)
  await assert.rejects(inspectVersion(file, { ...expected, sha256: '0'.repeat(64) }))
  const blank = { ...expected, etag: '""' }
  assert.equal((await inspectVersion(file, blank))?.verifiedSha256, expected.sha256)
  await assert.rejects(inspectVersion(file, { ...blank, sha256: null }))
  body = 'xyz'
  await assert.rejects(inspectVersion(file, expected))
  body = 'abc'; changed = true
  await assert.rejects(inspectVersion(file, expected))
  tag = '"different"'
  assert.equal((await inspectVersion(file, expected))?.etag, tag)
  tag = expected.etag
  assert.equal((await inspectVersion(file, expected))?.etag, tag)
  assert.equal(reads, 6)
})
