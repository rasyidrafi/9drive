import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  S3Client,
  S3ServiceException,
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
    { connectedAccountId: 'account', userId: 'owner', status: 'active', connectedAccount: { userId: 'owner', provider: 's3', status: 'connected' } },
    { connectedAccountId: 'account', userId: 'owner', status: 'active', connectedAccount: { userId: 'owner', provider: 's3', status: 'connected' } },
  ])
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

test('inspect forwards caller abort and a finite deadline to the SDK send', async () => {
  mockConfig()
  const signals: AbortSignal[] = []
  spyOn(S3Client.prototype, 'send').mockImplementation((async (command: HeadObjectCommand, options?: { abortSignal?: AbortSignal }) => {
    assert.ok(command instanceof HeadObjectCommand)
    const signal = options?.abortSignal
    assert.ok(signal)
    signals.push(signal)
    return await new Promise((_resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return }
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }) as never)
  const controller = new AbortController()
  const pending = s3.inspect(source, { id: 'key-abort', signal: controller.signal })
  while (signals.length === 0) await Promise.resolve()
  controller.abort(new Error('inspection cancelled'))
  await assert.rejects(pending, /inspection cancelled/)
  assert.equal(signals[0]?.aborted, true)
  await assert.rejects(s3.inspect(source, { id: 'key-timeout', timeoutMs: 20 }), /timed out/)
  assert.equal(signals[1]?.aborted, true)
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
    objectId: 'planned-key', outputBytes: 10n, outputMime: 'image/webp', sourceEtag: '"version"' } as unknown as Parameters<typeof directTransfer>[0]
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
  await assert.rejects(directTransfer({ ...job, file: { ...job.file, provider: 'google_drive' } }, request), { code: 'COMPRESSION_DIRECT_UNAVAILABLE' })
  replaceMethod(prisma.compressionJob, 'updateMany', async () => ({ count: 1 }))
  replaceMethod(prisma.compressionObject, 'findFirst', async () => ({ objectId: 'planned-key', bytes: 10n, session: encryptText(JSON.stringify(session())) }))
  spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof HeadObjectCommand) return { ContentLength: 1000, ETag: '"version"' }
    if (command instanceof ListPartsCommand) return { Parts: [{ PartNumber: 1, ETag: 'part', Size: 9 }] }
    assert.fail('unexpected provider operation')
  })
  const input = await directTransfer(job, request)
  assert.ok('url' in input && 'etag' in input && input.etag === '"version"')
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
  await assert.rejects(directTransfer(job, { action: 'ack', offset: '0' }), { code: 'COMPRESSION_DIRECT_UNAVAILABLE' })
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
    if (command instanceof HeadObjectCommand) return { ContentLength: 10, ETag: '"final"', ContentType: 'image/webp' }
    assert.fail('unexpected provider operation')
  })
  assert.deepEqual(await directTransfer(job, { action: 'ack', offset: '0' }), { offset: '10' })
  assert.deepEqual(events, ['complete', 'lease', '"final"'])
})

test('media and processing tickets bind the requested range and revision without fetching the object', async () => {
  const { signedInput } = await import('../src/modules/workers/signed-input.js')
  mockConfig()
  const job = directJob()
  const grant = { file: job.file, leaseExpiresAt: job.leaseExpiresAt, range: 'bytes=2-5', etag: '"revision"' }
  spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('signing must not download'))
  const ticket = await signedInput(grant)
  assert.ok(ticket)
  const url = new URL(ticket.url)
  assert.equal(url.pathname, '/original')
  assert.equal(ticket.etag, '"revision"')
  assert.deepEqual(url.searchParams.get('X-Amz-SignedHeaders')?.split(';'), ['host','if-match','range'])
  assert.equal(await signedInput({ ...grant, leaseExpiresAt: new Date(0) }), null)
  assert.equal(await signedInput({ ...grant, file: { ...grant.file, provider: 'google_drive' } }), null)
})

test('compressed multipart output binds the exact second part when the gateway ignores listing markers', async () => {
  mockConfig()
  const { chunkSize } = await import('../src/modules/compression/policy.js')
  const bytes = BigInt(chunkSize + 151)
  const offset = String(chunkSize)
  const job = { ...directJob(), outputBytes: bytes, outputMime: 'video/webm', originalBytes: bytes * 2n }
  const state = session({ offset, parts: ['first'] })
  replaceMethod(prisma.compressionObject, 'findFirst', async () => ({ objectId: state.id, bytes, session: encryptText(JSON.stringify(state)) }))
  let committed = 0
  replaceMethod(prisma, '$transaction', async (run: (tx: object) => Promise<unknown>) => run({
    compressionJob: { findFirst: async () => job },
    compressionObject: { updateMany: async () => { committed++; return { count: 1 } } },
  }))
  const first = { PartNumber: 1, Size: chunkSize, ETag: 'first' }
  const second = { PartNumber: 2, Size: 151, ETag: 'second' }
  let parts = [first]
  let lists = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    if (command instanceof ListPartsCommand) {
      lists++
      return { Parts: parts }
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      assert.deepEqual(command.input.MultipartUpload?.Parts, [{ PartNumber: 1, ETag: 'first' }, { PartNumber: 2, ETag: 'second' }])
      return {}
    }
    if (command instanceof HeadObjectCommand) return { ContentLength: Number(bytes), ETag: '"final"', ContentType: job.outputMime }
    assert.fail('unexpected provider operation')
  })
  const acknowledge = () => directTransfer(job, { action: 'ack', offset })
  for (const invalid of [[first], [first, second, second], [first, { ...second, Size: 150 }], [first, { ...second, ETag: '' }]]) {
    parts = invalid
    await assert.rejects(acknowledge(), { code: 'COMPRESSION_DIRECT_UNAVAILABLE' })
    assert.equal(committed, 0)
  }
  parts = [first, second]
  lists = 0
  assert.deepEqual(await acknowledge(), { offset: String(bytes) })
  assert.equal(lists, 1)
  assert.equal(committed, 1)
})
