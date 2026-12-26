import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, ListMultipartUploadsCommand, ListObjectsV2Command, PutObjectCommand, S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
  MAX_UPLOAD_BYTES: String(20 * 1024 * 1024),
})

// Keep the provider seam replaceable before loading the route.
const googleServicePath = require.resolve('../src/modules/google/google.service.js')
const googleService = { ...require(googleServicePath) }
require.cache[googleServicePath]!.exports = googleService
const { google } = require('../src/modules/google/google-sdk.js')

const mib = 1024 * 1024
const size = 17 * mib + 31
const block = Buffer.alloc(64 * 1024, 0x61)

function partBody(command: UploadPartCommand) {
  const { Body } = command.input
  assert.ok(Body instanceof Readable)
  return Body
}

function mockDb(t: TestContext, delegate: object, method: string, replacement: Function) {
  const original = Reflect.get(delegate, method)
  Reflect.set(delegate, method, replacement)
  t.after(() => Reflect.set(delegate, method, original))
}

async function setup(t: TestContext, failPublication = false) {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const config = {
    bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'), quotaBytes: null, prefix: '9drive',
  }
  const account = { id: 'account', provider: 's3', storageAccount: null, s3StorageConfig: { status: 'active', quotaBytes: null } }
  const rows = new Map<string, any>()
  const statuses: string[] = []
  const failureMessages: string[] = []
  mockDb(t, prisma.connectedAccount, 'findMany', async () => [account])
  mockDb(t, prisma.uploadRoutingPolicy, 'upsert', async () => ({ mode: 'most_available' }))
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => config)
  mockDb(t, prisma.uploadSession, 'create', async () => ({ id: 'session' }))
  mockDb(t, prisma.uploadSession, 'update', async ({ data }: any) => { statuses.push(data.status); return {} })
  mockDb(t, prisma.uploadSession, 'updateMany', async ({ data }: any) => {
    statuses.push(data.status)
    if (data.status === 'failed') failureMessages.push(data.errorMessage)
    return { count: 1 }
  })
  mockDb(t, prisma.storageAccount, 'upsert', async () => ({}))
  mockDb(t, prisma, '$transaction', async (run: Function) => {
    if (failPublication) throw new Error('database unavailable')
    return run(prisma)
  })
  mockDb(t, prisma.file, 'create', async ({ data }: any) => {
    const file = { checksum: null, ...data, id: data.name }
    rows.set(file.id, file)
    return file
  })
  mockDb(t, prisma.file, 'update', async ({ where, data }: any) => {
    const file = { ...rows.get(where.id), ...data }
    rows.set(where.id, file)
    return file
  })
  mockDb(t, prisma.file, 'deleteMany', async ({ where }: any) => { rows.delete(where.id); return { count: 1 } })
  return { rows, statuses, failureMessages }
}

async function setupGoogle(t: TestContext, drive: unknown, failPublication = false) {
  const { prisma } = await import('../src/config/prisma.js')
  const rows: any[] = []
  const statuses: string[] = []
  const account = { id: 'account', provider: 'google_drive', storageAccount: {
    totalBytes: 100n * BigInt(mib), availableBytes: 100n * BigInt(mib), lastSyncedAt: new Date(),
  } }
  mockDb(t, prisma.connectedAccount, 'findMany', async () => [account])
  mockDb(t, prisma.uploadRoutingPolicy, 'upsert', async () => ({ mode: 'most_available' }))
  mockDb(t, prisma.uploadSession, 'create', async () => ({ id: 'session' }))
  mockDb(t, prisma.uploadSession, 'update', async ({ data }: any) => { statuses.push(data.status); return {} })
  mockDb(t, prisma.uploadSession, 'updateMany', async ({ data }: any) => { statuses.push(data.status); return { count: 1 } })
  mockDb(t, prisma, '$transaction', async (run: Function) => {
    if (failPublication) throw new Error('database unavailable')
    return run(prisma)
  })
  mockDb(t, prisma.file, 'create', async ({ data }: any) => {
    const file = { id: 'file', checksum: null, status: 'active', ...data }
    rows.push(file)
    return file
  })
  t.mock.method(googleService, 'getAuthedGoogleClient', async () => ({}))
  t.mock.method(googleService, 'ensureGoogleAppFolder', async () => 'app-folder')
  t.mock.method(googleService, 'syncGoogleQuota', async () => ({}))
  t.mock.method(google, 'drive', () => drive)
  return { rows, statuses }
}

function request(actual: number, declared: number, onBytes: (n: number) => void = () => {}) {
  const boundary = 'streaming-boundary'
  const meta = JSON.stringify([{ fieldName: 'file-0', fileName: 'large.txt', mimeType: 'text/plain', sizeBytes: declared }])
  const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="filesMeta"\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file-0"; filename="large.txt"\r\nContent-Type: text/plain\r\n\r\n`)
  const trailer = Buffer.from(`\r\n--${boundary}--\r\n`)
  return Object.assign(Readable.from((async function* () {
    yield header
    for (let sent = 0; sent < actual; sent += block.length) {
      const part = block.subarray(0, Math.min(block.length, actual - sent))
      onBytes(part.length)
      yield part
    }
    yield trailer
  })(), { objectMode: false, highWaterMark: block.length }), {
    complete: true, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, user: { id: 'user' },
  })
}

function batchRequest(onSecondBytes: (n: number) => void) {
  const boundary = 'batch-boundary'
  const fileSize = 2 * mib
  const metadata = ['first.txt', 'second.txt'].map((fileName, i) => ({
    fieldName: `file-${i}`, fileName, mimeType: 'text/plain', sizeBytes: fileSize,
  }))
  return Object.assign(Readable.from((async function* () {
    yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="filesMeta"\r\n\r\n${JSON.stringify(metadata)}\r\n`)
    for (let i = 0; i < 2; i++) {
      yield Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file-${i}"; filename="${metadata[i].fileName}"\r\nContent-Type: text/plain\r\n\r\n`)
      for (let offset = 0; offset < fileSize; offset += block.length) {
        if (i === 1) onSecondBytes(block.length)
        yield block
      }
      yield Buffer.from('\r\n')
    }
    yield Buffer.from(`--${boundary}--\r\n`)
  })(), { objectMode: false, highWaterMark: block.length }), {
    complete: true, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, user: { id: 'user' },
  })
}

async function run(req: ReturnType<typeof request>) {
  const { handleUpload } = await import('../src/modules/uploads/upload.routes.js')
  let resolve!: (value: any) => void
  let reject!: (error?: unknown) => void
  const result = new Promise<any>((yes, no) => { resolve = yes; reject = no })
  class Response extends EventEmitter {
    writableFinished = false
    statusCode = 200
    status(code: number) { this.statusCode = code; return this }
    json(payload: unknown) { this.writableFinished = true; resolve({ status: this.statusCode, payload }) }
  }
  const res = new Response()
  void handleUpload(req as any, res as any, reject).catch(reject)
  return { res, result }
}

test('a later size field cannot authorize an earlier file in the same multipart chunk', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({}))
  const boundary = 'file-before-size'
  const body = Buffer.from([
    `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="early.txt"',
    'Content-Type: text/plain', '', 'abc',
    `--${boundary}`, 'Content-Disposition: form-data; name="sizeBytes"', '', '3',
    `--${boundary}--`, '',
  ].join('\r\n'))
  const req = Object.assign(Readable.from([body], { objectMode: false }), {
    complete: true, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, user: { id: 'user' },
  })
  const { result } = await run(req)
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SIZE_REQUIRED')
  assert.equal(send.mock.callCount(), 0)
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, [])
})

test('form S3 upload sends bounded multipart parts before the request finishes', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  let produced = 0
  let bytes = 0
  let parts = 0
  let started!: () => void
  let release!: () => void
  const firstPart = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) {
      parts++
      if (parts === 1) { started(); await gate }
      let partBytes = 0
      for await (const chunk of partBody(command)) {
        assert.ok(Buffer.isBuffer(chunk))
        partBytes += chunk.length
      }
      assert.equal(partBytes, command.input.ContentLength)
      bytes += partBytes
      return { ETag: `part-${parts}` }
    }
    if (command instanceof CompleteMultipartUploadCommand) return {}
    if (command instanceof ListObjectsV2Command) return { Contents: [] }
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(request(size, size, n => { produced += n }))
  await firstPart
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(produced < size, 'provider must start before the full file arrives')
  assert.ok(produced < 7 * mib, `backpressure failed, already read ${produced} bytes`)
  release()
  const response = await result
  assert.equal(response.status, 201)
  assert.equal(response.payload.files.length, 1)
  assert.equal(bytes, size)
  assert.ok(parts > 1)
  assert.equal(rows.get('large.txt').status, 'active')
  assert.deepEqual(statuses, ['completed'])
  await new Promise<void>(resolve => setImmediate(resolve))
})

test('batch uploads do not accumulate later file buffers while a provider is stalled', { timeout: 5000 }, async t => {
  await setup(t)
  let started!: () => void
  let release!: () => void
  const first = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let secondBytes = 0
  const puts: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    if (command instanceof PutObjectCommand) {
      const { Key } = command.input
      assert.ok(typeof Key === 'string')
      puts.push(Key)
      if (puts.length === 1) { started(); await gate }
      return {}
    }
    if (command instanceof ListObjectsV2Command) return { Contents: [] }
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(batchRequest(n => { secondBytes += n }))
  await first
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(puts.length, 1)
  assert.ok(secondBytes <= 3 * block.length, `read ${secondBytes} bytes from the next file`)
  release()
  const response = await result
  assert.equal(response.status, 201)
  assert.equal(response.payload.files.length, 2)
  assert.equal(puts.length, 2)
  await new Promise<void>(resolve => setImmediate(resolve))
})

test('form S3 rejects an overlong large file and aborts and deletes provider state', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  const commands: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    commands.push(command.constructor.name)
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) {
      for await (const _chunk of partBody(command)) { /* drain */ }
      return { ETag: `part-${command.input.PartNumber}` }
    }
    if (command instanceof AbortMultipartUploadCommand || command instanceof DeleteObjectCommand) return {}
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(request(size + 1, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SIZE_MISMATCH')
  assert.ok(commands.includes('AbortMultipartUploadCommand'))
  assert.ok(commands.includes('DeleteObjectCommand'))
  assert.ok(!commands.includes('CompleteMultipartUploadCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form S3 reports an actual file beyond the global limit as too large', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  const commands: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    commands.push(command.constructor.name)
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) {
      for await (const _chunk of partBody(command)) { /* drain */ }
      return { ETag: `part-${command.input.PartNumber}` }
    }
    if (command instanceof AbortMultipartUploadCommand || command instanceof DeleteObjectCommand) return {}
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(request(20 * mib + 1, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_TOO_LARGE')
  assert.ok(commands.includes('AbortMultipartUploadCommand'))
  assert.ok(!commands.includes('CompleteMultipartUploadCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form S3 recovers and aborts a multipart upload when the create response is lost', { timeout: 5000 }, async t => {
  const { rows, statuses, failureMessages } = await setup(t)
  const aborted: Array<{ key?: string; id?: string }> = []
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    if (command instanceof CreateMultipartUploadCommand) throw new Error('lost response: https://storage.example.test/?upload_id=fixture-private')
    if (command instanceof ListMultipartUploadsCommand) return { Uploads: [
      { Key: command.input.Prefix, UploadId: 'lost-id' },
      { Key: command.input.Prefix + '-other', UploadId: 'different-id' },
    ] }
    if (command instanceof AbortMultipartUploadCommand) { aborted.push({ key: command.input.Key, id: command.input.UploadId }); return {} }
    if (command instanceof DeleteObjectCommand) return {}
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(request(size, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_FAILED')
  assert.equal(response.payload.message, 'Upload failed')
  assert.doesNotMatch(JSON.stringify(response.payload), /storage\.example\.test|fixture-private/)
  assert.deepEqual(failureMessages, ['Upload failed'])
  assert.deepEqual(aborted.map(item => item.id), ['lost-id'])
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form S3 does not publish when a part is acknowledged without being consumed', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  const commands: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    commands.push(command.constructor.name)
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) return { ETag: 'early' }
    if (command instanceof AbortMultipartUploadCommand || command instanceof DeleteObjectCommand) return {}
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(request(size, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_FAILED')
  assert.ok(commands.includes('AbortMultipartUploadCommand'))
  assert.ok(!commands.includes('CompleteMultipartUploadCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form S3 removes the completed object and provisional row when publication fails', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t, true)
  const commands: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: any) => {
    commands.push(command.constructor.name)
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) {
      for await (const _chunk of partBody(command)) { /* drain */ }
      return { ETag: 'part' }
    }
    if (command instanceof CompleteMultipartUploadCommand || command instanceof DeleteObjectCommand) return {}
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { result } = await run(request(size, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_FAILED')
  assert.ok(commands.includes('CompleteMultipartUploadCommand'))
  assert.ok(commands.includes('DeleteObjectCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('a disconnected client cancels in-flight S3 work and releases provisional state', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  let started!: () => void
  let cleaned!: () => void
  const firstPart = new Promise<void>(resolve => { started = resolve })
  const cleanup = new Promise<void>(resolve => { cleaned = resolve })
  const commands: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: any, options: any) => {
    commands.push(command.constructor.name)
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) {
      started()
      return new Promise((_, reject) => {
        if (options.abortSignal.aborted) reject(new Error('aborted'))
        else options.abortSignal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }
    if (command instanceof AbortMultipartUploadCommand) return {}
    if (command instanceof DeleteObjectCommand) { cleaned(); return {} }
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const { res } = await run(request(size, size))
  await firstPart
  res.emit('close')
  await cleanup
  // Let session/provisional-row cleanup finish as well.
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(commands.includes('AbortMultipartUploadCommand'))
  assert.ok(commands.includes('DeleteObjectCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('account selection does not reuse an account disconnected during quota refresh', async t => {
  const { prisma } = await import('../src/config/prisma.js')
  const { selectAccount } = await import('../src/modules/uploads/upload-route-account.js')
  const account = { id: 'removed', provider: 'google_drive', storageAccount: {
    totalBytes: 100n, availableBytes: 90n, lastSyncedAt: new Date(0),
  } }
  let loads = 0
  mockDb(t, prisma.connectedAccount, 'findMany', async ({ where }: any) => {
    assert.deepEqual({ userId: where.userId, id: where.id, status: where.status },
      { userId: 'user', id: 'removed', status: 'connected' })
    return ++loads === 1 ? [account] : []
  })
  const sync = t.mock.method(googleService, 'syncGoogleQuota', async () => ({}))
  const selected = await selectAccount({ userId: 'user', targetAccountId: account.id, sizeBytes: 1n })
  assert.equal(loads, 2)
  assert.equal(sync.mock.callCount(), 1)
  assert.equal(selected, null)
})

test('resumable initialization persists only trusted Drive sessions and discards provider errors', async t => {
  const { prisma } = await import('../src/config/prisma.js')
  await setupGoogle(t, {})
  const { uploadRouter } = await import('../src/modules/uploads/upload.routes.js')
  const layer = uploadRouter.stack.find(item => item.route?.path === '/resumable/init')
  const handler = (layer?.route as any).stack.at(-1).handle
  const saved: any[] = []
  mockDb(t, prisma.uploadSession, 'create', async ({ data }: any) => {
    saved.push(data)
    return { id: 'new-session' }
  })
  const getClient = googleService.getAuthedGoogleClient
  getClient.mock.mockImplementation(async () => ({ getAccessToken: async () => ({ token: 'fixture' }) }))
  const location = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture'
  let discarded = 0
  const responses = [
    new Response(new ReadableStream({ cancel() { discarded++ } }), { status: 503 }),
    new Response(null, { headers: { Location: 'https://other.example.test/upload?upload_id=fixture' } }),
    new Response(null, { headers: { Location: location } }),
  ]
  const fetchMock: typeof fetch = async (_url, options) => {
    assert.equal(options?.redirect, 'error')
    assert.equal(options?.method, 'POST')
    assert.deepEqual(JSON.parse(String(options?.body)), { name: 'test.txt', parents: ['app-folder'] })
    const response = responses.shift()
    assert.ok(response)
    return response
  }
  t.mock.method(globalThis, 'fetch', fetchMock)
  const req = { user: { id: 'user' }, body: { fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: '3' } }
  const res = { status(code: number) { assert.equal(code, 201); return this }, json(data: unknown) { return data } }
  await assert.rejects(handler(req, res), { code: 'UPLOAD_INIT_FAILED', message: 'Could not start the upload.' })
  assert.equal(discarded, 1)
  await assert.rejects(handler(req, res), { code: 'INVALID_UPLOAD_SESSION' })
  assert.deepEqual(saved, [])
  assert.deepEqual(await handler(req, res), { sessionId: 'new-session', provider: 'google_drive', offset: 0 })
  assert.deepEqual(saved, [{ userId: 'user', targetConnectedAccountId: 'account', folderId: null,
    fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: 3n, status: 'uploading', googleSessionUri: location }])
})

test('form Google upload streams the exact body before publishing', { timeout: 5000 }, async t => {
  let received = 0
  let produced = 0
  let firstRead = 0
  const drive = { files: {
    async create({ media }: any) {
      for await (const chunk of media.body) {
        if (!received) firstRead = produced
        received += chunk.length
      }
      return { data: { id: 'google-id', name: 'large.txt', mimeType: 'text/plain', md5Checksum: 'checksum' } }
    },
    async delete() { assert.fail('valid upload must not be deleted') },
  } }
  const { rows, statuses } = await setupGoogle(t, drive)
  const { result } = await run(request(size, size, n => { produced += n }))
  const response = await result
  assert.equal(response.status, 201)
  assert.equal(received, size)
  assert.ok(firstRead < size)
  assert.equal(rows[0].providerFileId, 'google-id')
  assert.equal(rows[0].checksum, 'checksum')
  assert.deepEqual(statuses, ['completed'])
})

test('form Google does not publish a consumed upload without a provider file ID', { timeout: 5000 }, async t => {
  const deleted: string[] = []
  const drive = { files: {
    async create({ media }: any) {
      for await (const _chunk of media.body) { /* drain */ }
      return { data: { name: 'large.txt' } }
    },
    async delete({ fileId }: any) { deleted.push(fileId) },
  } }
  const { rows, statuses } = await setupGoogle(t, drive)
  const { result } = await run(request(1024, 1024))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_FAILED')
  assert.equal(response.payload.message, 'Upload failed')
  assert.deepEqual(deleted, [])
  assert.deepEqual(rows, [])
  assert.deepEqual(statuses, ['failed'])
})

test('form Google aborts the HTTP request on a stream size error', { timeout: 5000 }, async t => {
  let aborted = false
  const drive = { files: {
    async create({ media }: any, { signal }: any) {
      // googleapis pipes through intermediate streams that do not forward
      // source errors. Model an HTTP request that only stops on abort.
      media.body.resume()
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('HTTP request aborted'))
      }, { once: true }))
    },
    async delete() { assert.fail('no provider object was returned') },
  } }
  const { rows, statuses } = await setupGoogle(t, drive)
  const { result } = await run(request(size + 1, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SIZE_MISMATCH')
  assert.equal(aborted, true)
  assert.equal(rows.length, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form Google deletes an object returned before consuming its input', { timeout: 5000 }, async t => {
  const deleted: string[] = []
  const drive = { files: {
    async create() { return { data: { id: 'early' } } },
    async delete({ fileId }: any) { deleted.push(fileId) },
  } }
  const { rows, statuses } = await setupGoogle(t, drive)
  const { result } = await run(request(size, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_FAILED')
  assert.deepEqual(deleted, ['early'])
  assert.equal(rows.length, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form Google deletes a completed object when publication fails', { timeout: 5000 }, async t => {
  const deleted: string[] = []
  const drive = { files: {
    async create({ media }: any) {
      for await (const _chunk of media.body) { /* drain */ }
      return { data: { id: 'uploaded' } }
    },
    async delete({ fileId }: any) { deleted.push(fileId) },
  } }
  const { rows, statuses } = await setupGoogle(t, drive, true)
  const { result } = await run(request(size, size))
  const response = await result
  assert.equal(response.status, 400)
  assert.deepEqual(deleted, ['uploaded'])
  assert.equal(rows.length, 0)
  assert.deepEqual(statuses, ['failed'])
})
