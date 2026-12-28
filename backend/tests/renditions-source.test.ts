import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { google } from '../src/modules/google/google-sdk.js'
import { spyOnFetch } from './fetch-spy.js'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { maxInputBytes } = require('../src/modules/renditions/queue.js') as typeof import('../src/modules/renditions/queue.js')

const googleService = await import('../src/modules/google/google.service.js')
const { stageSource } = require('../src/modules/renditions/source.js') as typeof import('../src/modules/renditions/source.js')

const bytes = Buffer.from('0123456789')
const S3_CONFIG = {
  connectedAccountId: 'account',
  userId: 'owner',
  bucket: 'test-bucket',
  prefix: 'drive',
  region: 'us-east-1',
  endpoint: null,
  accessKeyIdEncrypted: encryptText('fixture-access-key'),
  secretAccessKeyEncrypted: encryptText('fixture-secret-key'),
  forcePathStyle: false,
  quotaBytes: null,
  status: 'active',
}

function s3File(overrides: Record<string, unknown> = {}) {
  return {
    id: 'file-1',
    userId: 'owner',
    connectedAccountId: 'account',
    provider: 's3',
    providerFileId: 'drive/owner/file-1/source.mp4',
    name: 'source.mp4',
    mimeType: 'video/mp4',
    sizeBytes: BigInt(bytes.length),
    checksum: null,
    status: 'active',
    deletedAt: null,
    connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'connected' },
    ...overrides,
  } as any
}

function googleFile(overrides: Record<string, unknown> = {}) {
  return {
    id: 'file-g',
    userId: 'owner',
    connectedAccountId: 'account-g',
    provider: 'google_drive',
    providerFileId: 'drive-file-1',
    name: 'source.mp4',
    mimeType: 'video/mp4',
    sizeBytes: BigInt(bytes.length),
    checksum: 'a'.repeat(32),
    status: 'active',
    deletedAt: null,
    connectedAccount: { id: 'account-g', userId: 'owner', provider: 'google_drive', status: 'connected' },
    ...overrides,
  } as any
}

function driveMetadata(overrides: Record<string, unknown> = {}) {
  return {
    id: 'drive-file-1',
    title: 'source.mp4',
    fileSize: String(bytes.length),
    mimeType: 'video/mp4',
    md5Checksum: 'a'.repeat(32),
    etag: '"metadata-1"',
    labels: { trashed: false },
    parents: [{ id: 'root', isRoot: true }],
    ...overrides,
  }
}

function headObject(overrides: Record<string, unknown> = {}) {
  return {
    ContentLength: bytes.length,
    ContentType: 'video/mp4',
    ETag: '"etag-1"',
    $metadata: { httpStatusCode: 200 },
    ...overrides,
  }
}

function getObjectResponse(body: Readable | Buffer, overrides: Record<string, unknown> = {}) {
  return {
    Body: Buffer.isBuffer(body) ? Readable.from([body]) : body,
    ContentLength: bytes.length,
    ContentType: 'video/mp4',
    ContentRange: `bytes 0-${bytes.length - 1}/${bytes.length}`,
    $metadata: { httpStatusCode: 206 },
    ...overrides,
  }
}

async function destination() {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'renditions-source-'))
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }))
  return path.join(root, 'input.mp4')
}

async function missing(file: string) {
  await assert.rejects(fs.stat(file), (error: NodeJS.ErrnoException) => {
    assert.equal(error.code, 'ENOENT')
    return true
  })
}

function mockS3Config() {
  const lookups: object[] = []
  const original = Reflect.get(prisma.s3StorageConfig, 'findFirstOrThrow')
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: { where: object }) => {
    lookups.push(where)
    return S3_CONFIG
  })
  onTestFinished(() => { Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', original) })
  return lookups
}

type S3Handlers = {
  head?: (call: number, command: HeadObjectCommand) => any
  get?: (command: GetObjectCommand, options: unknown) => any
}

function mockS3(handlers: S3Handlers = {}) {
  const calls: Array<{ type: 'head' | 'get'; input: any; options: unknown }> = []
  let heads = 0
  spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown, options?: unknown) => {
    if (command instanceof HeadObjectCommand) {
      heads++
      calls.push({ type: 'head', input: command.input, options })
      return handlers.head ? handlers.head(heads, command) : headObject()
    }
    if (command instanceof GetObjectCommand) {
      calls.push({ type: 'get', input: command.input, options })
      return handlers.get ? handlers.get(command, options) : getObjectResponse(bytes)
    }
    return assert.fail('Unexpected S3 command')
  })
  return calls
}

type GoogleHandlers = {
  metadata?: (call: number) => any
  media?: (url: URL, init: RequestInit, headers: Headers) => Response | Promise<Response>
}

function mockGoogle(handlers: GoogleHandlers = {}) {
  const calls = { metadata: 0, media: 0, mediaRanges: [] as Array<string | null> }
  const client = new google.auth.OAuth2()
  client.setCredentials({ access_token: 'fixture-google-token' })
  spyOn(googleService, 'getAuthedGoogleClient').mockResolvedValue(client)
  spyOnFetch(async (input, init = {}) => {
    const url = new URL(String(input))
    assert.equal(url.protocol, 'https:')
    assert.ok(['www.googleapis.com', 'content.googleapis.com'].includes(url.hostname))
    assert.equal(init.redirect, 'error')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), 'Bearer fixture-google-token')
    if (url.pathname.startsWith('/drive/v2/files/')) {
      calls.metadata++
      const value = handlers.metadata ? handlers.metadata(calls.metadata) : driveMetadata()
      if (value instanceof Response) return value
      return Response.json(value)
    }
    if (url.pathname.startsWith('/drive/v3/files/')) {
      calls.media++
      calls.mediaRanges.push(headers.get('range'))
      assert.equal(url.searchParams.get('alt'), 'media')
      if (handlers.media) return handlers.media(url, init, headers)
      return new Response(new Uint8Array(bytes), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`, 'Content-Length': String(bytes.length) },
      })
    }
    return assert.fail(`Unexpected Google URL: ${url.pathname}`)
  })
  return calls
}

test('s3 stages exact bytes privately and validates metadata before and after', async () => {
  mockS3Config()
  const calls = mockS3()
  const target = await destination()
  await stageSource(s3File(), { destination: target, signal: new AbortController().signal })
  assert.deepEqual(await fs.readFile(target), bytes)
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600)
  assert.deepEqual(calls.map(call => call.type), ['head', 'get', 'head'])
  assert.equal(calls[0].input.Bucket, 'test-bucket')
  assert.equal(calls[0].input.Key, 'drive/owner/file-1/source.mp4')
  assert.equal(calls[1].input.Range, `bytes=0-${bytes.length - 1}`)
  assert.equal(calls[1].input.IfMatch, '"etag-1"')
})

test('stages only the requested leading prefix with full-source version validation', async () => {
  mockS3Config()
  const s3Calls = mockS3({
    get: (command) => {
      assert.equal(command.input.Range, 'bytes=0-3')
      assert.equal(command.input.IfMatch, '"etag-1"')
      return getObjectResponse(bytes.subarray(0, 4), {
        ContentLength: 4,
        ContentRange: `bytes 0-3/${bytes.length}`,
      })
    },
  })
  const s3Target = await destination()
  await stageSource(s3File(), { destination: s3Target, signal: new AbortController().signal, prefixBytes: 4n })
  assert.deepEqual(await fs.readFile(s3Target), bytes.subarray(0, 4))
  assert.deepEqual(s3Calls.map(call => call.type), ['head', 'get', 'head'])

  const googleCalls = mockGoogle({
    media: (_url, _init, headers) => {
      assert.equal(headers.get('range'), 'bytes=0-3')
      return new Response(new Uint8Array(bytes.subarray(0, 4)), {
        status: 206,
        headers: { 'Content-Range': `bytes 0-3/${bytes.length}`, 'Content-Length': '4' },
      })
    },
  })
  const googleTarget = await destination()
  await stageSource(googleFile(), { destination: googleTarget, signal: new AbortController().signal, prefixBytes: 4n })
  assert.deepEqual(await fs.readFile(googleTarget), bytes.subarray(0, 4))
  assert.deepEqual(googleCalls.mediaRanges, ['bytes=0-3'])
  assert.ok(googleCalls.metadata >= 2)
})

test('rejects provider responses that ignore or exceed a requested prefix', async () => {
  mockS3Config()
  mockS3({ get: () => getObjectResponse(bytes) })
  const s3Target = await destination()
  await assert.rejects(stageSource(s3File(), { destination: s3Target, signal: new AbortController().signal, prefixBytes: 4n }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_UNAVAILABLE')
    return true
  })
  await missing(s3Target)

  mockGoogle({
    media: () => new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { 'Content-Length': String(bytes.length) },
    }),
  })
  const googleTarget = await destination()
  await assert.rejects(stageSource(googleFile(), { destination: googleTarget, signal: new AbortController().signal, prefixBytes: 4n }))
  await missing(googleTarget)
})

test('google_drive stages exact bytes privately and validates metadata before and after', async () => {
  const calls = mockGoogle()
  const target = await destination()
  await stageSource(googleFile(), { destination: target, signal: new AbortController().signal })
  assert.deepEqual(await fs.readFile(target), bytes)
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600)
  assert.equal(calls.media, 1)
  assert.deepEqual(calls.mediaRanges, [`bytes=0-${bytes.length - 1}`])
  assert.ok(calls.metadata >= 2, 'metadata is checked before and after the transfer')
})

test('rejects invalid ownership, state, dimensions and pre-aborted signals without provider calls', async () => {
  mockS3Config()
  spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('provider must not be called'))
  spyOn(googleService, 'getAuthedGoogleClient').mockImplementation(() => assert.fail('provider must not be called'))
  const target = await destination()

  const aborted = new AbortController()
  aborted.abort(new Error('pre-aborted'))
  const cases = [
    [s3File({ connectedAccount: { id: 'account', userId: 'owner', provider: 's3', status: 'disconnected' } }), new AbortController().signal],
    [s3File({ connectedAccount: { id: 'account', userId: 'other', provider: 's3', status: 'connected' } }), new AbortController().signal],
    [s3File({ connectedAccount: { id: 'other', userId: 'owner', provider: 's3', status: 'connected' } }), new AbortController().signal],
    [s3File({ connectedAccount: { id: 'account', userId: 'owner', provider: 'google_drive', status: 'connected' } }), new AbortController().signal],
    [s3File({ provider: 'other', connectedAccount: { id: 'account', userId: 'owner', provider: 'other', status: 'connected' } }), new AbortController().signal],
    [s3File({ status: 'deleted' }), new AbortController().signal],
    [s3File({ deletedAt: new Date() }), new AbortController().signal],
    [s3File({ sizeBytes: 0n }), new AbortController().signal],
    [s3File({ sizeBytes: -1n }), new AbortController().signal],
    [s3File({ sizeBytes: BigInt(maxInputBytes('video')) + 1n }), new AbortController().signal],
    [s3File({ mimeType: '' }), new AbortController().signal],
    [s3File(), aborted.signal],
  ] as const
  for (const [file, signal] of cases) {
    await assert.rejects(stageSource(file, { destination: target, signal }))
    await missing(target)
  }
  for (const prefix of [0n, -1n]) {
    await assert.rejects(stageSource(s3File(), { destination: target, signal: new AbortController().signal, prefixBytes: prefix }))
    await missing(target)
  }
})

test('does not overwrite an existing destination or remove a file it did not create', async () => {
  mockS3Config()
  spyOn(S3Client.prototype, 'send').mockImplementation(() => assert.fail('provider must not be called'))
  const target = await destination()
  await fs.writeFile(target, 'keep-me', { mode: 0o600 })
  await assert.rejects(stageSource(s3File(), { destination: target, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_UNAVAILABLE')
    return true
  })
  assert.equal(await fs.readFile(target, 'utf8'), 'keep-me')
})

test('rejects provider metadata that does not match the file snapshot', async () => {
  mockS3Config()
  let rejectGet = true
  mockS3({
    head: () => headObject({ ContentLength: bytes.length + 1 }),
    get: () => { rejectGet = false; return getObjectResponse(bytes) },
  })
  const target = await destination()
  await assert.rejects(stageSource(s3File(), { destination: target, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_CHANGED')
    return true
  })
  assert.equal(rejectGet, true, 'must not download after metadata mismatch')
  await missing(target)

  const googleTarget = await destination()
  const calls = mockGoogle({
    metadata: () => driveMetadata({ md5Checksum: 'b'.repeat(32) }),
    media: () => assert.fail('must not download after checksum mismatch'),
  })
  await assert.rejects(stageSource(googleFile(), { destination: googleTarget, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_CHANGED')
    return true
  })
  assert.equal(calls.media, 0)
  await missing(googleTarget)
})

test('rejects mime mismatches and inconsistent provider metadata', async () => {
  mockS3Config()
  mockS3({ head: () => headObject({ ContentType: 'image/png' }) })
  const target = await destination()
  await assert.rejects(stageSource(s3File(), { destination: target, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_CHANGED')
    return true
  })
  await missing(target)
})

test('enforces strict byte bounds for short and excess provider streams', async () => {
  mockS3Config()
  let mode: 'short' | 'long' = 'short'
  const calls = mockS3({
    get: () => mode === 'short'
      ? getObjectResponse(bytes.subarray(0, bytes.length - 1), { ContentLength: bytes.length })
      : getObjectResponse(Buffer.concat([bytes, Buffer.from('!')]), { ContentLength: bytes.length }),
  })
  const shortTarget = await destination()
  await assert.rejects(stageSource(s3File(), { destination: shortTarget, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_UNAVAILABLE')
    return true
  })
  await missing(shortTarget)

  mode = 'long'
  const longTarget = await destination()
  await assert.rejects(stageSource(s3File(), { destination: longTarget, signal: new AbortController().signal }))
  await missing(longTarget)
  assert.equal(calls.filter(call => call.type === 'get').length, 2)
})

test('rejects wrong provider ranges, lengths and encodings without leaving partial files', async () => {
  mockS3Config()
  let response = getObjectResponse(bytes, { ContentRange: 'bytes 0-8/10' })
  mockS3({ get: () => response })
  const target = await destination()
  await assert.rejects(stageSource(s3File(), { destination: target, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_UNAVAILABLE')
    return true
  })
  await missing(target)

  const googleTarget = await destination()
  mockGoogle({
    media: () => new Response(new Uint8Array(bytes), {
      status: 206,
      headers: { 'Content-Length': String(bytes.length), 'Content-Range': `bytes 1-${bytes.length - 1}/${bytes.length}` },
    }),
  })
  await assert.rejects(stageSource(googleFile(), { destination: googleTarget, signal: new AbortController().signal }))
  await missing(googleTarget)
})

test('rejects s3 and google_drive version changes observed after the transfer', async () => {
  mockS3Config()
  mockS3({
    head: call => call === 1 ? headObject() : headObject({ ETag: '"etag-2"' }),
  })
  const s3Target = await destination()
  await assert.rejects(stageSource(s3File(), { destination: s3Target, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_CHANGED')
    return true
  })
  await missing(s3Target)

  const googleTarget = await destination()
  // source inspect before and after the transfer
  mockGoogle({
    metadata: call => call === 2 ? driveMetadata({ etag: '"metadata-2"' }) : driveMetadata(),
  })
  await assert.rejects(stageSource(googleFile(), { destination: googleTarget, signal: new AbortController().signal }), (error: any) => {
    assert.equal(error.code, 'RENDITION_SOURCE_CHANGED')
    return true
  })
  await missing(googleTarget)
})

test('aborts during metadata lookup, destroys late resources and removes the destination', async () => {
  mockS3Config()
  let headStarted!: () => void
  const started = new Promise<void>(resolve => { headStarted = resolve })
  mockS3({
    head: () => {
      headStarted()
      return new Promise(() => {})
    },
  })
  const target = await destination()
  const controller = new AbortController()
  const pending = stageSource(s3File(), { destination: target, signal: controller.signal })
  await started
  controller.abort(new Error('cancelled-metadata'))
  await assert.rejects(pending, /cancelled-metadata/)
  await missing(target)
})

test('aborts an s3 body transfer, destroys the upstream stream and removes the partial file', async () => {
  mockS3Config()
  let started!: () => void
  const firstChunk = new Promise<void>(resolve => { started = resolve })
  let closed!: () => void
  const streamClosed = new Promise<void>(resolve => { closed = resolve })
  let sent = false
  const body = new Readable({
    read() {
      if (!sent) {
        sent = true
        this.push(bytes.subarray(0, 4))
        started()
      }
    },
  })
  body.once('close', () => closed())
  mockS3({ get: () => getObjectResponse(body) })
  const target = await destination()
  const controller = new AbortController()
  const pending = stageSource(s3File(), { destination: target, signal: controller.signal })
  await firstChunk
  await new Promise(resolve => setImmediate(resolve))
  controller.abort(new Error('cancelled-s3'))
  await assert.rejects(pending, /cancelled-s3/)
  await streamClosed
  await missing(target)
})

test('aborts while waiting for google_drive headers and cancels a stalled body', async () => {
  let mediaStarted!: () => void
  const waiting = new Promise<void>(resolve => { mediaStarted = resolve })
  mockGoogle({
    media: () => {
      mediaStarted()
      return new Promise<Response>(() => {})
    },
  })
  const headerTarget = await destination()
  const headerController = new AbortController()
  const headerPending = stageSource(googleFile(), { destination: headerTarget, signal: headerController.signal })
  await waiting
  headerController.abort(new Error('cancelled-google-headers'))
  await assert.rejects(headerPending, /cancelled-google-headers/)
  await missing(headerTarget)

  let sent = false
  let cancelled!: () => void
  const bodyCancelled = new Promise<void>(resolve => { cancelled = resolve })
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true
        controller.enqueue(bytes.subarray(0, 4))
        return
      }
      return new Promise(() => {})
    },
    cancel() { cancelled() },
  })
  mockGoogle({
    media: () => new Response(stream, {
      status: 206,
      headers: { 'Content-Range': `bytes 0-${bytes.length - 1}/${bytes.length}`, 'Content-Length': String(bytes.length) },
    }),
  })
  const bodyTarget = await destination()
  const bodyController = new AbortController()
  const bodyPending = stageSource(googleFile(), { destination: bodyTarget, signal: bodyController.signal })
  await new Promise(resolve => setTimeout(resolve, 10))
  bodyController.abort(new Error('cancelled-google-body'))
  await assert.rejects(bodyPending, /cancelled-google-body/)
  await bodyCancelled
  await missing(bodyTarget)
})

test('never logs or exposes provider credentials in errors', async () => {
  const logs = [
    spyOn(console, 'log').mockImplementation(() => assert.fail('must not log')),
    spyOn(console, 'warn').mockImplementation(() => assert.fail('must not log')),
    spyOn(console, 'error').mockImplementation(() => assert.fail('must not log')),
  ]
  mockS3Config()
  mockS3({
    get: () => {
      throw Object.assign(new Error('https://fixture-access-key:fixture-secret-key@provider.test/?token=fixture-token'), {
        name: 'AccessDenied', $metadata: { httpStatusCode: 403 },
      })
    },
  })
  const target = await destination()
  await assert.rejects(stageSource(s3File(), { destination: target, signal: new AbortController().signal }), (error: Error) => {
    assert.equal((error as any).code, 'RENDITION_SOURCE_UNAVAILABLE')
    assert.ok(!error.message.includes('fixture-access-key'))
    assert.ok(!error.message.includes('fixture-secret-key'))
    assert.ok(!error.message.includes('fixture-token'))
    assert.ok(!error.message.includes('provider.test'))
    return true
  })
  await missing(target)

  const googleTarget = await destination()
  mockGoogle({
    media: () => { throw new Error('Bearer fixture-google-token https://www.googleapis.com/?key=fixture-secret') },
  })
  await assert.rejects(stageSource(googleFile(), { destination: googleTarget, signal: new AbortController().signal }), (error: Error) => {
    assert.equal((error as any).code, 'RENDITION_SOURCE_UNAVAILABLE')
    assert.ok(!error.message.includes('fixture-google-token'))
    assert.ok(!error.message.includes('fixture-secret'))
    assert.ok(!error.message.includes('googleapis.com'))
    return true
  })
  await missing(googleTarget)
  for (const log of logs) assert.equal(log.mock.calls.length, 0)
})

afterEach(() => { mock.restore() })

test('a blank S3 checksum requires the exact published output and provider timestamp', async () => {
  const { inspectVersion } = await import('../src/modules/renditions/source.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const file = s3File({ contentSha256: 'a'.repeat(64), checksum: '"known"' })
  file.compressedVersion = sourceVersion(file)
  const original = prisma.compressionJob.findFirst
  Reflect.set(prisma.compressionJob, 'findFirst', async ({ where }: any) => where.userId === file.userId &&
    where.fileId === file.id && where.objectId === file.providerFileId && where.status === 'completed' &&
    where.outputModifiedAt.getTime() === 1234 && where.sha256 === file.contentSha256 ? { id: 'job' } : null)
  onTestFinished(() => { Reflect.set(prisma.compressionJob, 'findFirst', original) })
  const read = (modifiedMs: number, etag = '""') => inspectVersion(file, { total: file.sizeBytes, length: file.sizeBytes,
    signal: AbortSignal.timeout(1000), store: { inspect: async () => ({ id: file.providerFileId, size: file.sizeBytes,
      mimeType: file.mimeType, checksum: etag, etag, modifiedMs }) } as never })
  assert.equal((await read(1234)).etag, '""')
  await assert.rejects(read(1235))
  await assert.rejects(read(1234, '"another"'))
  file.compressedVersion = null
  await assert.rejects(read(1234))
})
