import { mock, spyOn, afterAll, afterEach, beforeAll, beforeEach, onTestFinished, test } from 'bun:test'
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { File, MediaJob } from '@prisma/client'
import { google as sdk } from '../src/modules/google/google-sdk.js'
import { spyOnFetch } from './fetch-spy.js'
import { s3ConfigFixture } from './s3-config-fixture.js'
import assert from 'node:assert/strict'
import { createServer, get, type Server } from 'node:http'
import { Readable } from 'node:stream'
import express from 'express'
import sharp from 'sharp'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const scheduler = await import('../src/modules/media/scheduler.js')
const google = await import('../src/modules/google/google.service.js')
const s3 = await import('../src/modules/s3/s3.service.js')
const capture = await import('../src/modules/files/capture-date.js')
const realCapture = capture.recordCaptureDate
const { HttpError } = require('../src/utils/http-error.js')
const { serveInput } = require('../src/modules/media/input.js')
const { MediaWorkerClient } = require('../src/modules/media-renderer/client.js')

const createdAt = new Date('2022-01-01T00:00:00Z')
const updatedAt = new Date('2022-01-02T00:00:00Z')
const worker = { id: 'worker', userId: 'owner' }
const rawFetch = global.fetch
let server: Server
let port: number

type State = {
  bytes: Buffer; provider: string; mime: string; indexed: boolean
  checks: number; valid: boolean; failOnCheck?: number
  changeOnOpen: boolean; revokeOnOpen: boolean; invalidOrigin: 'none' | 'ignored' | 'wrong-range' | 'wrong-size' | 'encoding' | 'status-200-range'
  requests: Array<{ provider: string; range?: string; key: string }>
  captureBytes: Buffer[]; updates: any[]; destroyed: number
  stalled: boolean; streamClosed?: () => void; clientDestroyed?: () => void
  fileUpdatedAt: Date; changeMetadataOnOpen: boolean
}
let state: State

function file(): File {
  return {
    id: 'file', userId: 'owner', connectedAccountId: 'account', provider: state.provider,
    providerFileId: 'key/with spaces', mimeType: state.mime, sizeBytes: BigInt(state.bytes.length),
    checksum: 'checksum', status: 'active', mediaIndexedAt: state.indexed ? createdAt : null,
    mediaWidth: null, mediaHeight: null,
    createdAt, updatedAt: state.fileUpdatedAt,
    name: 'input', compressedVersion: null, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
    thumbnailOverrideVersion: null, thumbnailOverrideSource: null, folderId: null,
    localPlacement: false, providerMissing: false, originalSha256: null, originalSizeBytes: null,
    contentSha256: null, pendingSha256: null, verifyAfter: null, starred: false, capturedAt: null,
    galleryAt: createdAt, animationDelaysMs: null, uploadedAt: null, aiAutomationProcessedAt: null, deletedAt: null,
  }
}

function replace(target: object, key: string, value: unknown) {
  const original = Reflect.get(target, key)
  Reflect.set(target, key, value)
  onTestFinished(() => { Reflect.set(target, key, original) })
}

function mockLeaseAndCredentials() {
  replace(prisma, '$transaction', async (fn: (tx: unknown) => unknown) => fn(prisma))
  replace(prisma.connectedAccount, 'findFirst', async ({ where }: any) =>
    where.id === 'account' && where.userId === 'owner' && where.provider === state.provider && where.status === 'connected'
      ? { id: 'account', userId: 'owner', provider: state.provider, status: 'connected' } : null)
  replace(prisma.file, 'updateMany', async (args: any) => { state.updates.push(args); return { count: 1 } })
  spyOn(scheduler, 'checkLease').mockImplementation(async (_tx, { worker: identity, id, lease }) => {
    state.checks++
    if (!state.valid || state.failOnCheck === state.checks || identity.id !== 'worker' || identity.userId !== 'owner' || id !== 'job' || lease !== 'valid-lease') {
      throw new HttpError(403, 'LEASE_INVALID', 'Lease is not valid.')
    }
    const job: MediaJob = {
      id, fileId: 'file', userId: 'owner', task: state.mime.startsWith('image/') ? 'image.thumbnail' : 'video.thumbnail',
      sourceVersion: 'v1', profileVersion: 1, priority: 10, status: 'leased', attempt: 1, queuedAt: createdAt,
      createdAt, updatedAt, availableAt: createdAt, startedAt: createdAt, processingFinishedAt: null,
      completedAt: null, progressPercent: null, etaAt: null, workerId: identity.id, leaseHash: null,
      leaseExpiresAt: null, errorCode: null, outputKey: null, outputBytes: null,
    }
    return { ...job, file: file() }
  })
  const oauth = new sdk.auth.OAuth2()
  oauth.setCredentials({ access_token: 'provider-secret' })
  spyOn(google, 'getAuthedGoogleClient').mockResolvedValue(oauth)
  spyOn(s3, 'getS3ConfigForAccount').mockImplementation(async (id, userId) => {
    assert.equal(id, 'account'); assert.equal(userId, 'owner')
    return s3ConfigFixture()
  })
}

function origin(range: string | undefined) {
  let start = 0
  let end = state.bytes.length - 1
  if (range) {
    const match = /^bytes=(\d+)-(\d+)$/.exec(range)
    assert.ok(match)
    start = Number(match[1]); end = Number(match[2])
  }
  const ignored = state.invalidOrigin === 'ignored' && !!range
  let bytes = ignored ? state.bytes : state.bytes.subarray(start, end + 1)
  let contentRange = range && !ignored ? `bytes ${start}-${end}/${state.bytes.length}` : undefined
  if (range && state.invalidOrigin === 'wrong-range') contentRange = `bytes 0-${end}/${state.bytes.length}`
  if (state.invalidOrigin === 'wrong-size') bytes = bytes.subarray(0, Math.max(0, bytes.length - 1))
  if (state.changeOnOpen) state.bytes = Buffer.concat([state.bytes, Buffer.from('!')])
  if (state.changeMetadataOnOpen) state.fileUpdatedAt = new Date('2022-03-01T00:00:00Z')
  if (state.revokeOnOpen) state.valid = false
  return { bytes, contentRange, encoding: state.invalidOrigin === 'encoding' ? 'gzip' : undefined,
    status: range && !ignored && state.invalidOrigin !== 'status-200-range' ? 206 : 200 }
}

function mockS3() {
  const client = new S3Client({ region: 'us-east-1' })
  onTestFinished(() => { client.destroy() })
  spyOn(s3, 'createS3Client').mockReturnValue(client)
  spyOn(client, 'send').mockImplementation(async (command: unknown) => {
    assert.ok(command instanceof GetObjectCommand)
    const { Key, Range } = command.input
    assert.ok(Key)
    state.requests.push({ provider: 's3', range: Range, key: Key })
    const result = origin(Range)
    let body: Readable = Readable.from([result.bytes])
    if (state.stalled) {
      let sent = false
      body = new Readable({ read() { if (!sent) { sent = true; this.push(result.bytes.subarray(0, 1)) } } })
      body.once('close', () => state.streamClosed?.())
    }
    return {
      Body: body, ContentLength: result.bytes.length, ContentEncoding: result.encoding,
      ContentRange: result.contentRange, $metadata: { httpStatusCode: result.status },
    }
  })
  const destroy = client.destroy.bind(client)
  spyOn(client, 'destroy').mockImplementation(() => { destroy(); state.destroyed++; state.clientDestroyed?.() })
}

function mockFetch() {
  spyOnFetch(async (input, init) => {
    const url = String(input)
    if (url.startsWith(`http://127.0.0.1:${port}/`)) return rawFetch(input, init)
    assert.equal(url, 'https://www.googleapis.com/drive/v3/files/key%2Fwith%20spaces?alt=media')
    const headers = new Headers(init?.headers)
    assert.equal(headers.get('authorization'), 'Bearer provider-secret')
    assert.equal(headers.get('accept-encoding'), 'identity')
    const range = headers.get('range') ?? undefined
    state.requests.push({ provider: 'google_drive', range, key: 'key/with spaces' })
    const result = origin(range)
    return new Response(new Uint8Array(result.bytes), {
      status: result.status,
      headers: { 'Content-Length': String(result.bytes.length), ...(result.contentRange ? { 'Content-Range': result.contentRange } : {}),
        ...(result.encoding ? { 'Content-Encoding': result.encoding } : {}) },
    })
  })
}

async function request(range?: string, lease = 'valid-lease') {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    get({ host: '127.0.0.1', port, path: '/input', headers: { ...(range !== undefined ? { Range: range } : {}), 'X-Worker-Lease': lease } }, response => {
      const parts: Buffer[] = []
      response.on('data', chunk => parts.push(Buffer.from(chunk)))
      response.on('aborted', () => reject(new Error('response aborted')))
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, body: Buffer.concat(parts) }))
    }).on('error', reject)
  })
}

beforeAll(async () => {
  const app = express()
  app.get('/input', async (req, res) => serveInput({ req, res }, { worker, id: 'job', lease: req.get('X-Worker-Lease') ?? '' }))
  app.get('/jobs/:id/input', async (req, res) => serveInput({ req, res }, { worker, id: req.params.id, lease: req.get('X-Worker-Lease') ?? '' }))
  app.use((error: any, _req: any, res: any, _next: any) => {
    if (res.headersSent) return res.destroy()
    res.status(error.status ?? 500).json({ code: error.code ?? 'INTERNAL_SERVER_ERROR' })
  })
  server = createServer(app)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as any).port
})

beforeEach(() => {
  state = {
    bytes: Buffer.from('0123456789'), provider: 'google_drive', mime: 'video/mp4', indexed: true,
    checks: 0, valid: true, changeOnOpen: false, revokeOnOpen: false, invalidOrigin: 'none',
    requests: [], captureBytes: [], updates: [], destroyed: 0, stalled: false,
    fileUpdatedAt: updatedAt, changeMetadataOnOpen: false,
  }
  mockLeaseAndCredentials()
  mockS3()
  spyOn(capture, 'recordCaptureDate').mockImplementation(async (_file: unknown, bytes: Buffer) => { state.captureBytes.push(Buffer.from(bytes)) })
  mockFetch()
})

afterEach(() => { mock.restore() })
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
})

test('restricted source is refused before opening an origin', async () => {
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  replace(prisma.mediaRecoveryJob, 'findFirst', async () => ({ sourceSha256: 'digest', file: { contentSha256: 'digest' } }))
  try {
    const response = await request()
    assert.equal(response.status, 404)
    assert.equal(state.requests.length, 0)
  } finally {
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  }
})

for (const provider of ['google_drive', 's3']) {
  test(`${provider} serves full and normalized single ranges with correct headers`, async () => {
    state.provider = provider
    for (const [header, expected, forwarded] of [
      [undefined, '0123456789', undefined],
      ['bytes=2-5', '2345', 'bytes=2-5'],
      ['bytes=7-', '789', 'bytes=7-9'],
      ['bytes=-4', '6789', 'bytes=6-9'],
      ['bytes=8-999', '89', 'bytes=8-9'],
      ['bytes=-99', '0123456789', 'bytes=0-9'],
    ] as const) {
      const response = await request(header)
      assert.equal(response.status, header ? 206 : 200)
      assert.equal(response.body.toString(), expected)
      assert.equal(response.headers['content-length'], String(expected.length))
      assert.equal(response.headers['accept-ranges'], 'bytes')
      assert.equal(response.headers['cache-control'], 'private, no-store')
      assert.equal(response.headers['content-range'], header ? `bytes ${forwarded!.slice(6)}/10` : undefined)
      assert.equal(state.requests.at(-1)?.range, forwarded)
    }
    if (provider === 's3') assert.equal(state.destroyed, 6)
  })

  test(`${provider} rejects ignored or inaccurate upstream ranges`, async () => {
    state.provider = provider
    for (const mode of ['ignored', 'wrong-range', 'wrong-size', 'encoding'] as const) {
      state.invalidOrigin = mode
      const result = await request('bytes=3-5')
      assert.equal(result.status, 502, mode)
      assert.equal(JSON.parse(result.body.toString()).code, 'MEDIA_SOURCE_UNAVAILABLE')
    }
  })
}

test('rejects invalid and unsatisfiable ranges without contacting an origin', async () => {
  for (const range of ['', 'bytes=10-', 'bytes=-0', 'bytes=5-4', 'bytes=1-2,4-5', 'bytes=-', 'items=1-2', 'bytes=abc-def']) {
    const response = await request(range)
    assert.equal(response.status, 416, range)
    assert.equal(response.headers['content-range'], 'bytes */10')
    assert.equal(JSON.parse(response.body.toString()).code, 'MEDIA_INVALID_RANGE')
  }
  assert.equal(state.requests.length, 0)
})

test('checks the lease before contacting storage and rechecks after provider setup', async () => {
  assert.equal((await request('bytes=1-2', 'stolen-lease')).status, 403)
  assert.equal(state.requests.length, 0)
  state.revokeOnOpen = true
  assert.equal((await request('bytes=1-2')).status, 403)
  assert.equal(state.requests.length, 1)
})

test('accepts a provider that returns status 200 with an accurate Content-Range', async () => {
  state.provider = 's3'
  state.invalidOrigin = 'status-200-range'
  const response = await request('bytes=2-5')
  assert.equal(response.status, 206)
  assert.equal(response.body.toString(), '2345')
})

test('built-in worker range client accepts image and video inputs from both providers', async () => {
  const client = new MediaWorkerClient(`http://127.0.0.1:${port}`, 'worker-token')
  const job = { id: 'job', lease: 'valid-lease' }
  for (const provider of ['google_drive', 's3']) {
    state.provider = provider
    state.mime = 'video/mp4'
    assert.equal((await client.readRange(job, { start: 3, end: 7, total: 10, signal: new AbortController().signal })).toString(), '34567')
    state.mime = 'image/jpeg'
    state.indexed = false
    assert.equal((await client.readRange(job, { start: 0, end: 9, total: 10, signal: new AbortController().signal })).toString(), '0123456789')
  }
})

test('rechecks a live stream before releasing a large chunk', async () => {
  state.provider = 's3'
  state.bytes = Buffer.alloc(1024 * 1024, 7)
  state.failOnCheck = 3 // after opening, before the first large chunk is sent
  await assert.rejects(request('bytes=0-1048575'))
  assert.ok(state.checks >= 3)
  assert.equal(state.destroyed, 1)
})

test('client disconnect destroys a stalled upstream stream', async () => {
  state.provider = 's3'
  state.stalled = true
  const closed = new Promise<void>(resolve => { state.streamClosed = resolve })
  const client = get({ host: '127.0.0.1', port, path: '/input', headers: { Range: 'bytes=0-9', 'X-Worker-Lease': 'valid-lease' } }, response => {
    response.once('data', () => client.destroy())
    response.on('error', () => {})
  })
  client.on('error', () => {})
  await closed
})

test('stalled streaming and capture reads time out and close their origins', async () => {
  const timeout = AbortSignal.timeout
  AbortSignal.timeout = ms => timeout(ms === 45_000 || ms === 15_000 ? 20 : ms)
  try {
    state.provider = 's3'
    state.stalled = true
    const firstDestroyed = new Promise<void>(resolve => { state.clientDestroyed = resolve })
    await assert.rejects(request('bytes=0-9'))
    await firstDestroyed
    assert.equal(state.destroyed, 1)

    state.mime = 'image/jpeg'
    state.indexed = false
    const secondDestroyed = new Promise<void>(resolve => { state.clientDestroyed = resolve })
    const response = await request('bytes=0-9')
    await secondDestroyed
    assert.equal(response.status, 502)
    assert.equal(state.destroyed, 2)
    assert.equal(state.captureBytes.length, 0)
  } finally {
    AbortSignal.timeout = timeout
  }
})

test('provider credential and configuration lookups cannot hold a request past its deadline', async () => {
  const timeout = AbortSignal.timeout
  AbortSignal.timeout = ms => timeout(ms === 45_000 ? 20 : ms)
  try {
    spyOn(google, 'getAuthedGoogleClient').mockImplementation(() => new Promise(() => {}))
    assert.equal((await request('bytes=0-9')).status, 502)
    state.provider = 's3'
    spyOn(s3, 'getS3ConfigForAccount').mockImplementation(() => new Promise(() => {}))
    assert.equal((await request('bytes=0-9')).status, 502)
    assert.equal(state.requests.length, 0)
  } finally {
    AbortSignal.timeout = timeout
  }
})

test('does not return bytes when the file changes while opening the origin', async () => {
  state.changeOnOpen = true
  const response = await request('bytes=1-2')
  assert.equal(response.status, 409)
  assert.equal(JSON.parse(response.body.toString()).code, 'MEDIA_SOURCE_CHANGED')
})

test('a full-image Range enriches once from complete bytes before returning the source', async () => {
  state.mime = 'image/jpeg'
  state.indexed = false
  const response = await request('bytes=0-9')
  assert.equal(response.status, 206)
  assert.equal(response.body.toString(), '0123456789')
  assert.equal(response.headers['content-range'], 'bytes 0-9/10')
  assert.deepEqual(state.captureBytes, [state.bytes])
  // The built-in worker requests the entire image as a range; avoid fetching it twice.
  assert.deepEqual(state.requests.map(r => r.range), [undefined])
})

test('partial image ranges index and serve the same bounded origin read', async () => {
  state.provider = 's3'
  state.mime = 'image/jpeg'
  state.indexed = false
  const response = await request('bytes=4-6')
  assert.equal(response.status, 206)
  assert.equal(response.body.toString(), '456')
  assert.deepEqual(state.captureBytes, [state.bytes])
  assert.deepEqual(state.requests.map(r => r.range), [undefined])
  assert.equal(state.destroyed, 1)
})

test('uses the current file snapshot for capture indexing after a metadata-only change', async () => {
  state.mime = 'image/jpeg'
  state.indexed = false
  state.changeMetadataOnOpen = true
  spyOn(capture, 'recordCaptureDate').mockImplementation(realCapture)
  const response = await request('bytes=0-9')
  assert.equal(response.status, 206)
  assert.equal(state.updates.length, 1)
  assert.equal(state.updates[0].where.updatedAt.toISOString(), '2022-03-01T00:00:00.000Z')
})

test('image input preserves real EXIF capture-date enrichment', async () => {
  const tiff = Buffer.alloc(64)
  tiff.write('II', 0); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(1, 8); tiff.writeUInt16LE(34665, 10); tiff.writeUInt16LE(4, 12)
  tiff.writeUInt32LE(1, 14); tiff.writeUInt32LE(26, 18)
  tiff.writeUInt16LE(1, 26); tiff.writeUInt16LE(36867, 28); tiff.writeUInt16LE(2, 30)
  tiff.writeUInt32LE(20, 32); tiff.writeUInt32LE(44, 36)
  tiff.write('2023:05:14 12:00:00\0', 44, 'ascii')
  const app1Length = Buffer.alloc(2); app1Length.writeUInt16BE(tiff.length + 8)
  const jpeg = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'red' } }).jpeg().toBuffer()
  state.bytes = Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), app1Length, Buffer.from('Exif\0\0'), tiff, jpeg.subarray(2)])
  state.mime = 'image/jpeg'
  state.indexed = false
  spyOn(capture, 'recordCaptureDate').mockImplementation(realCapture)
  const response = await request(`bytes=0-${state.bytes.length - 1}`)
  assert.equal(response.status, 206)
  assert.deepEqual(response.body, state.bytes)
  assert.equal(state.updates.length, 1)
  assert.equal(state.updates[0].where.userId, 'owner')
  assert.equal(state.updates[0].where.updatedAt, updatedAt)
  assert.equal(state.updates[0].data.capturedAt.toISOString(), '2023-05-14T12:00:00.000Z')
  assert.equal(state.updates[0].data.galleryAt.toISOString(), '2023-05-14T12:00:00.000Z')
})

test('does not enrich an image when its lease is revoked during the source read', async () => {
  state.mime = 'image/jpeg'
  state.indexed = false
  state.revokeOnOpen = true
  assert.equal((await request('bytes=0-9')).status, 403)
  assert.equal(state.captureBytes.length, 0)
})
