import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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

function fileSha256(size: number) {
  const hash = createHash('sha256')
  for (let offset = 0; offset < size; offset += block.length) hash.update(block.subarray(0, size - offset))
  return hash.digest('hex')
}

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

type FormAdmissionOptions = { quotaBytes?: bigint; conflict?: 'DUPLICATE_FILE' | 'UPLOAD_IN_PROGRESS' }

async function mockFormAdmission(t: TestContext, options: FormAdmissionOptions = {}) {
  const { prisma } = await import('../src/config/prisma.js')
  const steps: string[] = []
  mockDb(t, prisma, '$queryRaw', async (sql: TemplateStringsArray) => {
    const text = sql.join('?')
    if (text.includes('FROM storage_accounts')) {
      steps.push('storage')
      return [{ totalBytes: options.quotaBytes, availableBytes: options.quotaBytes }]
    }
    if (text.includes('FROM users')) steps.push('user')
    return [{ uploadedAt: new Date() }]
  })
  mockDb(t, prisma.uploadSession, 'findFirst', async ({ where }: any) => {
    assert.equal(where.userId, 'user')
    assert.ok(where.status.in.includes('s3_form'))
    assert.match(where.expectedSha256, /^[a-f0-9]{64}$/)
    steps.push('session lookup')
    return options.conflict === 'UPLOAD_IN_PROGRESS' ? { id: 'in-progress' } : null
  })
  mockDb(t, prisma.file, 'findFirst', async () => {
    steps.push('file lookup')
    return options.conflict === 'DUPLICATE_FILE' ? { id: 'duplicate' } : null
  })
  return steps
}

async function setup(t: TestContext, options: FormAdmissionOptions & { failPublication?: boolean } = {}) {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const quotaBytes = options.quotaBytes ?? null
  const config = {
    bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'), quotaBytes, prefix: '9drive',
  }
  const account = { id: 'account', provider: 's3', s3StorageConfig: { status: 'active', quotaBytes },
    storageAccount: quotaBytes === null ? null : { totalBytes: quotaBytes, availableBytes: quotaBytes, lastSyncedAt: new Date() } }
  const steps = await mockFormAdmission(t, options)
  const rows = new Map<string, any>()
  const statuses: string[] = []
  const failureMessages: string[] = []
  const sessions: any[] = []
  mockDb(t, prisma.connectedAccount, 'findMany', async () => [account])
  mockDb(t, prisma.uploadRoutingPolicy, 'upsert', async () => ({ mode: 'most_available' }))
  mockDb(t, prisma.s3StorageConfig, 'findFirstOrThrow', async () => config)
  mockDb(t, prisma.uploadSession, 'create', async ({ data }: any) => {
    steps.push('insert')
    sessions.push(data)
    return { id: 'session' }
  })
  mockDb(t, prisma.uploadSession, 'groupBy', async () => [])
  mockDb(t, prisma.uploadSession, 'aggregate', async () => ({ _sum: { sizeBytes: null } }))
  mockDb(t, prisma.compressionObject, 'aggregate', async () => ({ _sum: { bytes: null } }))
  mockDb(t, prisma.uploadSession, 'update', async ({ data }: any) => { statuses.push(data.status); return {} })
  mockDb(t, prisma.uploadSession, 'updateMany', async ({ data }: any) => {
    statuses.push(data.status)
    if (data.status === 'failed') failureMessages.push(data.errorMessage)
    return { count: 1 }
  })
  mockDb(t, prisma.storageAccount, 'upsert', async () => ({}))
  mockDb(t, prisma.storageAccount, 'findUnique', async () => null)
  mockDb(t, prisma.storageAccount, 'updateMany', async () => ({ count: 1 }))
  mockDb(t, prisma, '$transaction', async (run: Function, transactionOptions?: object) => {
    if (options.failPublication && transactionOptions === undefined) throw new Error('database unavailable')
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
  return { rows, statuses, failureMessages, sessions, steps }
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
  mockDb(t, prisma, '$transaction', async (run: Function, transactionOptions?: object) => {
    if (failPublication && transactionOptions === undefined) throw new Error('database unavailable')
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

async function setupFormGoogle(t: TestContext, { drive, failPublication }: { drive: unknown; failPublication?: boolean }) {
  const steps = await mockFormAdmission(t)
  return { ...await setupGoogle(t, drive, failPublication), steps }
}

function request(actual: number, { declared = actual, onBytes, metaFields }: {
  declared?: number; onBytes?: (n: number) => void; metaFields?: Record<string, unknown>
} = {}) {
  const boundary = 'streaming-boundary'
  const meta = JSON.stringify([{ fieldName: 'file-0', fileName: 'large.txt', mimeType: 'text/plain', sizeBytes: declared,
    sha256: fileSha256(declared), ...metaFields }])
  const header = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="filesMeta"\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file-0"; filename="large.txt"\r\nContent-Type: text/plain\r\n\r\n`)
  const trailer = Buffer.from(`\r\n--${boundary}--\r\n`)
  return Object.assign(Readable.from((async function* () {
    yield header
    for (let sent = 0; sent < actual; sent += block.length) {
      const part = block.subarray(0, Math.min(block.length, actual - sent))
      onBytes?.(part.length)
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
    fieldName: `file-${i}`, fileName, mimeType: 'text/plain', sizeBytes: fileSize, sha256: fileSha256(fileSize), allowDuplicate: i === 1,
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

test('a later filesMeta field cannot authorize an earlier file in the same multipart chunk', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t)
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({}))
  const boundary = 'file-before-size'
  const body = Buffer.from([
    `--${boundary}`, 'Content-Disposition: form-data; name="file"; filename="early.txt"',
    'Content-Type: text/plain', '', 'abc',
    `--${boundary}`, 'Content-Disposition: form-data; name="filesMeta"', '', '[]',
    `--${boundary}--`, '',
  ].join('\r\n'))
  const req = Object.assign(Readable.from([body], { objectMode: false }), {
    complete: true, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` }, user: { id: 'user' },
  })
  const { result } = await run(req)
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_INVALID_METADATA')
  assert.equal(send.mock.callCount(), 0)
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, [])
})

test('form metadata requires a lowercase SHA-256 before file bytes and validates explicit overrides', { timeout: 5000 }, async t => {
  const { sessions } = await setup(t)
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({}))
  const sha256 = fileSha256(3)
  for (const req of [
    request(3, { metaFields: { sha256: sha256.toUpperCase() } }),
    request(3, { metaFields: { sha256: undefined } }),
    request(3, { metaFields: { allowDuplicate: 'true' } }),
  ]) {
    const { result } = await run(req)
    const response = await result
    assert.equal(response.status, 400)
    assert.equal(response.payload.code, 'UPLOAD_INVALID_METADATA')
  }
  assert.equal(send.mock.callCount(), 0)
  assert.deepEqual(sessions, [])
})

test('capped S3 form checks in-flight duplicates under storage-then-user locks', { timeout: 5000 }, async t => {
  const { sessions, steps } = await setup(t, { quotaBytes: 100n, conflict: 'UPLOAD_IN_PROGRESS' })
  const send = t.mock.method(S3Client.prototype, 'send', async () => ({}))
  const { result } = await run(request(3))
  const response = await result
  assert.equal(response.status, 409)
  assert.equal(response.payload.code, 'UPLOAD_IN_PROGRESS')
  assert.deepEqual(steps, ['storage', 'user', 'session lookup', 'file lookup'])
  assert.deepEqual(sessions, [])
  assert.equal(send.mock.callCount(), 0)
})

test('single-file form rejects existing content by default and accepts an explicit override', { timeout: 5000 }, async t => {
  const { rows, sessions, steps } = await setup(t, { conflict: 'DUPLICATE_FILE' })
  const send = t.mock.method(S3Client.prototype, 'send', async (command: object) => {
    if (command instanceof PutObjectCommand) return {}
    if (command instanceof ListObjectsV2Command) return { Contents: [] }
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const sha256 = fileSha256(3)
  const blocked = await (await run(request(3))).result
  assert.equal(blocked.status, 409)
  assert.equal(blocked.payload.code, 'DUPLICATE_FILE')
  assert.deepEqual(steps, ['user', 'session lookup', 'file lookup'])
  assert.equal(send.mock.callCount(), 0)
  const allowed = await (await run(request(3, { metaFields: { allowDuplicate: true } }))).result
  assert.equal(allowed.status, 201)
  assert.equal(allowed.payload.files.length, 1)
  assert.doesNotThrow(() => JSON.stringify(allowed.payload))
  assert.deepEqual(steps, ['user', 'session lookup', 'file lookup', 'insert'])
  assert.equal(sessions[0].expectedSha256, sha256)
  assert.equal(rows.get('large.txt').originalSha256, sha256)
  assert.equal(rows.get('large.txt').contentSha256, sha256)
  assert.equal(rows.get('large.txt').originalSizeBytes, 3n)
  await new Promise<void>(resolve => setImmediate(resolve))
})

test('form S3 upload sends bounded multipart parts before the request finishes', { timeout: 5000 }, async t => {
  const { rows, statuses, sessions } = await setup(t)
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
  const { result } = await run(request(size, { onBytes: n => { produced += n } }))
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
  assert.equal(rows.get('large.txt').contentSha256, fileSha256(size))
  assert.equal(rows.get('large.txt').originalSha256, fileSha256(size))
  assert.equal(rows.get('large.txt').originalSizeBytes, BigInt(size))
  assert.equal(sessions[0].expectedSha256, fileSha256(size))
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
  const { result } = await run(request(size + 1, { declared: size }))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SIZE_MISMATCH')
  assert.ok(commands.includes('AbortMultipartUploadCommand'))
  assert.ok(commands.includes('DeleteObjectCommand'))
  assert.ok(!commands.includes('CompleteMultipartUploadCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form S3 aborts a same-size SHA-256 mismatch without completing its multipart upload', { timeout: 5000 }, async t => {
  const { rows, sessions, statuses } = await setup(t)
  let forwarded = 0
  const commands: string[] = []
  t.mock.method(S3Client.prototype, 'send', async (command: object) => {
    commands.push(command.constructor.name)
    if (command instanceof CreateMultipartUploadCommand) return { UploadId: 'upload' }
    if (command instanceof UploadPartCommand) {
      for await (const chunk of partBody(command)) forwarded += chunk.length
      return { ETag: `part-${command.input.PartNumber}` }
    }
    if (command instanceof AbortMultipartUploadCommand || command instanceof DeleteObjectCommand) return {}
    assert.fail(`unexpected command ${command.constructor.name}`)
  })
  const sha256 = '0'.repeat(64)
  const { result } = await run(request(size, { metaFields: { sha256 } }))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SHA256_MISMATCH')
  assert.equal(sessions[0].expectedSha256, sha256)
  assert.ok(forwarded > 0 && forwarded < size)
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
  const { result } = await run(request(20 * mib + 1, { declared: size }))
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
  const { result } = await run(request(size))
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
  const { result } = await run(request(size))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_FAILED')
  assert.ok(commands.includes('AbortMultipartUploadCommand'))
  assert.ok(!commands.includes('CompleteMultipartUploadCommand'))
  assert.equal(rows.size, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form S3 removes the completed object and provisional row when publication fails', { timeout: 5000 }, async t => {
  const { rows, statuses } = await setup(t, { failPublication: true })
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
  const { result } = await run(request(size))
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
  const { res } = await run(request(size))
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
  const saved = new Map<string, Record<string, unknown>>()
  mockDb(t, prisma.uploadSession, 'create', async ({ data }: any) => {
    assert.equal(data.status, 'google_initializing')
    saved.set('new-session', data)
    return { id: 'new-session' }
  })
  mockDb(t, prisma.uploadSession, 'deleteMany', async ({ where }: any) => ({ count: Number(saved.delete(where.id)) }))
  mockDb(t, prisma.uploadSession, 'updateMany', async ({ where, data }: any) => {
    assert.equal(saved.get(where.id)?.status, 'google_initializing')
    saved.set(where.id, { ...saved.get(where.id), ...data })
    return { count: 1 }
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
  const sha256 = 'a'.repeat(64)
  const req = { user: { id: 'user' }, body: { fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: '3', sha256, allowDuplicate: true } }
  const res = { status(code: number) { assert.equal(code, 201); return this }, json(data: unknown) { return data } }
  await assert.rejects(handler(req, res), { code: 'UPLOAD_INIT_FAILED', message: 'Could not start the upload.' })
  assert.equal(discarded, 1)
  await assert.rejects(handler(req, res), { code: 'INVALID_UPLOAD_SESSION' })
  assert.equal(saved.size, 0)
  assert.deepEqual(await handler(req, res), { sessionId: 'new-session', provider: 'google_drive', offset: 0 })
  assert.deepEqual(saved.get('new-session'), { userId: 'user', targetConnectedAccountId: 'account', folderId: null,
    fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: 3n, expectedSha256: sha256, status: 'uploading', googleSessionUri: location })
})

test('resumable init requires lowercase SHA-256 and defaults the duplicate override to false', async () => {
  const { parseResumableInit } = await import('../src/modules/uploads/upload-request.js')
  const body = { fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: '3' }
  const sha256 = 'a'.repeat(64)
  assert.throws(() => parseResumableInit(body))
  assert.equal(parseResumableInit({ ...body, sha256 }).allowDuplicate, false)
  assert.equal(parseResumableInit({ ...body, sha256, allowDuplicate: true }).allowDuplicate, true)
  for (const invalid of [sha256.toUpperCase(), sha256.slice(1), `${sha256}\n`, null])
    assert.throws(() => parseResumableInit({ ...body, sha256: invalid }))
  assert.throws(() => parseResumableInit({ ...body, sha256, allowDuplicate: 'true' }))
})

test('Drive init reserves the hash before provider I/O and releases it on failure', { timeout: 5000 }, async (t) => {
  const { prisma } = await import('../src/config/prisma.js')
  await setupGoogle(t, {})
  const { initializeUpload } = await import('../src/modules/uploads/upload-route-init.js')
  const sha256 = 'a'.repeat(64)
  const location = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture'
  let providerStarted!: () => void
  let failProvider!: () => void
  const started = new Promise<void>((resolve) => { providerStarted = resolve })
  const providerFailure = new Promise<Response>((resolve) => {
    failProvider = () => resolve(new Response(null, { status: 503 }))
  })
  let locked = false
  let fileExists = false
  const rows = new Map<string, { status: string; expectedSha256: string; createdAt: Date }>()
  mockDb(t, prisma, '$transaction', async (run: Function, options: object) => {
    assert.deepEqual(options, { isolationLevel: 'ReadCommitted' })
    try { return await run(prisma) } finally { locked = false }
  })
  mockDb(t, prisma, '$queryRaw', async (sql: TemplateStringsArray, userId: string) => {
    assert.match(sql.join('?'), /FROM users WHERE id = \? FOR UPDATE/)
    assert.equal(userId, 'user')
    locked = true
  })
  mockDb(t, prisma.file, 'findFirst', async ({ where }: any) => {
    assert.ok(locked)
    assert.deepEqual(where, { userId: 'user', status: 'active', deletedAt: null,
      OR: [{ originalSha256: sha256 }, { contentSha256: sha256 }, { pendingSha256: sha256 }] })
    return fileExists ? { id: 'file' } : null
  })
  mockDb(t, prisma.uploadSession, 'findFirst', async ({ where }: any) => {
    assert.ok(locked)
    assert.equal(where.userId, 'user')
    assert.equal(where.expectedSha256, sha256)
    assert.ok(where.status.in.includes('google_initializing'))
    assert.ok(!where.status.in.includes('completed'))
    const cutoff = where.OR[0].s3UpdatedAt.gte
    assert.ok(cutoff instanceof Date)
    assert.deepEqual(where.OR, [
      { s3UpdatedAt: { gte: cutoff } },
      { createdAt: { gte: cutoff } },
    ])
    const match = [...rows].find(([, row]) => where.status.in.includes(row.status) && row.createdAt >= cutoff)
    return match ? { id: match[0] } : null
  })
  mockDb(t, prisma.uploadSession, 'create', async ({ data }: any) => {
    assert.equal(data.expectedSha256, sha256)
    assert.equal(data.status, 'google_initializing')
    const id = rows.has('session') ? 'override' : 'session'
    assert.equal(locked, id === 'session')
    rows.set(id, { ...data, createdAt: new Date() })
    return { id }
  })
  mockDb(t, prisma.uploadSession, 'deleteMany', async ({ where }: any) => {
    assert.deepEqual(where, { id: 'session', userId: 'user', status: 'google_initializing' })
    return { count: Number(rows.delete(where.id)) }
  })
  mockDb(t, prisma.uploadSession, 'updateMany', async ({ where, data }: any) => {
    const row = rows.get(where.id)
    assert.equal(row?.status, 'google_initializing')
    assert.ok(row)
    assert.deepEqual(data, { status: 'uploading', googleSessionUri: location })
    row.status = data.status
    return { count: 1 }
  })
  googleService.getAuthedGoogleClient.mock.mockImplementation(async () => ({ getAccessToken: async () => ({ token: 'fixture' }) }))
  let attempts = 0
  t.mock.method(globalThis, 'fetch', async () => {
    assert.ok(!locked)
    if (++attempts !== 1) return new Response(null, { headers: { Location: location } })
    assert.equal(rows.get('session')?.status, 'google_initializing')
    providerStarted()
    return await providerFailure
  })
  const init = (allowDuplicate = false) => initializeUpload(
    { user: { id: 'user' }, body: { fileName: 'test.txt', mimeType: 'text/plain', sizeBytes: '3', sha256, allowDuplicate } } as Parameters<typeof initializeUpload>[0],
    { status(code: number) { assert.equal(code, 201); return this }, json(data: unknown) { return data } } as Parameters<typeof initializeUpload>[1],
  )
  const failed = assert.rejects(init(), { code: 'UPLOAD_INIT_FAILED' })
  await started
  try { await assert.rejects(init(), { code: 'UPLOAD_IN_PROGRESS', status: 409 }) } finally { failProvider() }
  await failed
  assert.equal(rows.size, 0)
  fileExists = true
  await assert.rejects(init(), { code: 'DUPLICATE_FILE', status: 409 })
  assert.equal(attempts, 1)
  fileExists = false
  rows.set('expired', { status: 'uploading', expectedSha256: sha256, createdAt: new Date(0) })
  rows.set('completed', { status: 'completed', expectedSha256: sha256, createdAt: new Date() })
  assert.deepEqual(await init(), { sessionId: 'session', provider: 'google_drive', offset: 0 })
  fileExists = true
  assert.deepEqual(await init(true), { sessionId: 'override', provider: 'google_drive', offset: 0 })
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
  const { rows, statuses, steps } = await setupFormGoogle(t, { drive })
  const { result } = await run(request(size, { onBytes: n => { produced += n } }))
  const response = await result
  assert.equal(response.status, 201)
  assert.equal(received, size)
  assert.ok(firstRead < size)
  assert.equal(rows[0].providerFileId, 'google-id')
  assert.equal(rows[0].checksum, 'checksum')
  assert.equal(rows[0].originalSha256, fileSha256(size))
  assert.equal(rows[0].contentSha256, fileSha256(size))
  assert.equal(rows[0].originalSizeBytes, BigInt(size))
  assert.deepEqual(steps, ['user', 'session lookup', 'file lookup'])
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
  const { rows, statuses } = await setupFormGoogle(t, { drive })
  const { result } = await run(request(1024))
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
  const { rows, statuses } = await setupFormGoogle(t, { drive })
  const { result } = await run(request(size + 1, { declared: size }))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SIZE_MISMATCH')
  assert.equal(aborted, true)
  assert.equal(rows.length, 0)
  assert.deepEqual(statuses, ['failed'])
})

test('form Google aborts a same-size SHA-256 mismatch before sending the full body or end', { timeout: 5000 }, async t => {
  let forwarded = 0
  let ended = false
  let aborted = false
  const drive = { files: {
    async create({ media }: any, { signal }: any) {
      media.body.on('data', (chunk: Buffer) => { forwarded += chunk.length })
      media.body.once('end', () => { ended = true })
      return new Promise((_, reject) => signal.addEventListener('abort', () => {
        aborted = true
        reject(new Error('HTTP request aborted'))
      }, { once: true }))
    },
    async delete() { assert.fail('no provider object was returned') },
  } }
  const { rows, statuses } = await setupFormGoogle(t, { drive })
  const { result } = await run(request(size, { metaFields: { sha256: '0'.repeat(64) } }))
  const response = await result
  assert.equal(response.status, 400)
  assert.equal(response.payload.code, 'UPLOAD_SHA256_MISMATCH')
  assert.ok(forwarded > 0 && forwarded < size)
  assert.equal(ended, false)
  assert.equal(aborted, true)
  assert.deepEqual(rows, [])
  assert.deepEqual(statuses, ['failed'])
})

test('form Google deletes an object returned before consuming its input', { timeout: 5000 }, async t => {
  const deleted: string[] = []
  const drive = { files: {
    async create() { return { data: { id: 'early' } } },
    async delete({ fileId }: any) { deleted.push(fileId) },
  } }
  const { rows, statuses } = await setupFormGoogle(t, { drive })
  const { result } = await run(request(size))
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
  const { rows, statuses } = await setupFormGoogle(t, { drive, failPublication: true })
  const { result } = await run(request(size))
  const response = await result
  assert.equal(response.status, 400)
  assert.deepEqual(deleted, ['uploaded'])
  assert.equal(rows.length, 0)
  assert.deepEqual(statuses, ['failed'])
})
