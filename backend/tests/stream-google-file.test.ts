import { mock, spyOn, afterEach, beforeEach, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Writable } from 'node:stream'
import type { Response } from 'express'
import { google as sdk } from '../src/modules/google/google-sdk.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const google = await import('../src/modules/google/google.service.js')
const { streamGoogleFile } = require('../src/modules/files/stream-google-file.js') as typeof import('../src/modules/files/stream-google-file.js')

const realFetch = global.fetch
afterEach(() => { mock.restore() })
beforeEach(() => {
  const client = new sdk.auth.OAuth2()
  client.setCredentials({ access_token: 'provider-secret' })
  spyOn(google, 'getAuthedGoogleClient').mockResolvedValue(client)
})

class StreamResponse extends Writable {
  statusCode?: number
  headers = new Map<string, string>()
  chunks: Buffer[] = []
  jsonBody?: unknown
  private resolveFirstWrite!: () => void
  firstWrite = new Promise<void>(resolve => { this.resolveFirstWrite = resolve })
  private held?: () => void
  private holdFirst: boolean

  constructor(options: { holdFirst?: boolean } = {}) {
    super({ highWaterMark: 16 * 1024 })
    this.holdFirst = options.holdFirst ?? false
  }

  status(code: number) { this.statusCode = code; return this }
  setHeader(name: string, value: string) { this.headers.set(name.toLowerCase(), value); return this }
  json(payload: unknown) {
    this.jsonBody = payload
    this.end(JSON.stringify(payload))
    return this
  }
  releaseHeld() {
    this.holdFirst = false
    const callback = this.held
    this.held = undefined
    callback?.()
  }
  _write(chunk: Buffer, _encoding: BufferEncoding, callback: () => void) {
    this.chunks.push(Buffer.from(chunk))
    this.resolveFirstWrite()
    if (this.holdFirst) {
      this.holdFirst = false
      this.held = callback
      return
    }
    callback()
  }
}

function file(overrides: Record<string, unknown> = {}) {
  return {
    id: 'file',
    name: 'movie.mp4',
    mimeType: 'video/mp4',
    provider: 'google_drive',
    providerFileId: 'drive-file',
    connectedAccount: { id: 'account' },
    ...overrides,
  } as Parameters<typeof streamGoogleFile>[0]
}

function useFetch(handler: (...args: Parameters<typeof fetch>) => ReturnType<typeof fetch>) {
  global.fetch = Object.assign(handler, { preconnect: realFetch.preconnect })
  onTestFinished(() => { global.fetch = realFetch })
}

const response = (body: Uint8Array | string, init: ResponseInit = {}) =>
  new globalThis.Response(typeof body === 'string' ? body : new Uint8Array(body), {
    ...init,
    headers: { 'Content-Length': String(typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength), ...(init.headers ?? {}) },
  })

test('full, bounded, suffix and open-ended responses preserve provider headers and never mislabel an ignored Range', async () => {
  let upstream = {
    status: 200 as number,
    headers: {} as Record<string, string>,
    body: new Uint8Array(Buffer.from('0123456789')),
  }
  const requests: Array<{ url: string; range: string | null; authorization: string | null; encoding: string | null; signal: AbortSignal | null }> = []
  useFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    requests.push({
      url: String(input),
      range: headers.get('range'),
      authorization: headers.get('authorization'),
      encoding: headers.get('accept-encoding'),
      signal: init?.signal as AbortSignal | null,
    })
    return new globalThis.Response(upstream.body, { status: upstream.status, headers: upstream.headers })
  }))

  const cases: Array<{
    range: string | undefined; status: number; headers: Record<string, string>; body: string
    expectedStatus: number; expectedBody: string; expectedRange: string | null
  }> = [
    { range: undefined, status: 200, headers: {}, body: '0123456789', expectedStatus: 200, expectedBody: '0123456789', expectedRange: null },
    { range: 'bytes=2-5', status: 206, headers: { 'Content-Range': 'bytes 2-5/10' }, body: '2345', expectedStatus: 206, expectedBody: '2345', expectedRange: 'bytes=2-5' },
    { range: 'bytes=-4', status: 206, headers: { 'Content-Range': 'bytes 6-9/10' }, body: '6789', expectedStatus: 206, expectedBody: '6789', expectedRange: 'bytes=-4' },
    { range: 'bytes=7-', status: 206, headers: { 'Content-Range': 'bytes 7-9/10' }, body: '789', expectedStatus: 206, expectedBody: '789', expectedRange: 'bytes=7-' },
    { range: 'bytes=2-5', status: 200, headers: {}, body: '0123456789', expectedStatus: 200, expectedBody: '0123456789', expectedRange: 'bytes=2-5' },
  ]

  for (const item of cases) {
    upstream = {
      status: item.status,
      headers: { ...item.headers, 'Content-Length': String(Buffer.byteLength(item.body)) },
      body: new Uint8Array(Buffer.from(item.body)),
    }
    const res = new StreamResponse()
    await streamGoogleFile(file(), { range: item.range, res: res as unknown as Response, disposition: 'inline' })
    const call = requests.at(-1)!
    assert.equal(call.url, 'https://www.googleapis.com/drive/v3/files/drive-file?alt=media')
    assert.equal(call.range, item.expectedRange)
    assert.equal(call.authorization, 'Bearer provider-secret')
    assert.equal(call.encoding, 'identity')
    assert.equal(res.statusCode, item.expectedStatus)
    assert.equal(res.headers.get('content-type'), 'video/mp4')
    assert.equal(res.headers.get('accept-ranges'), 'bytes')
    assert.equal(res.headers.get('content-length'), String(Buffer.byteLength(item.expectedBody)))
    assert.equal(res.headers.get('content-range'), item.headers['Content-Range'])
    assert.match(res.headers.get('content-disposition')!, /^inline;/)
    assert.equal(Buffer.concat(res.chunks).toString(), item.expectedBody)
    assert.ok(res.writableFinished)
    assert.equal(call.signal?.aborted, false)
  }
})

test('rejects a partial 206 response without a valid Content-Range and cancels its body', async () => {
  for (const contentRange of [undefined, 'bytes 5-2/10', 'bytes 0-10/10', 'bytes nope', 'bytes */10']) {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array([1, 2, 3, 4])) },
      cancel() { cancelled = true },
    })
    useFetch((async () => new globalThis.Response(body, {
      status: 206,
      headers: { 'Content-Length': '4', ...(contentRange ? { 'Content-Range': contentRange } : {}) },
    })))
    const res = new StreamResponse()
    await streamGoogleFile(file(), { range: 'bytes=0-3', res: res as unknown as Response })
    assert.equal(res.statusCode, 502, contentRange)
    assert.deepEqual(res.jsonBody, {
      code: 'GOOGLE_FILE_STREAM_FAILED',
      message: 'Google Drive returned an invalid partial response.',
    })
    assert.equal(res.headers.get('content-range'), undefined)
    assert.equal(cancelled, true)
  }
})

test('ignores malformed Content-Range on a full 200 response instead of forwarding it', async () => {
  useFetch((async () => new globalThis.Response(new Uint8Array(Buffer.from('full')), {
    status: 200,
    headers: { 'Content-Length': '4', 'Content-Range': 'bytes nope' },
  })))
  const res = new StreamResponse()
  await streamGoogleFile(file(), { range: 'bytes=0-1', res: res as unknown as Response })
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers.get('content-range'), undefined)
  assert.equal(Buffer.concat(res.chunks).toString(), 'full')
})

test('preserves an unsatisfiable provider status and valid Content-Range', async () => {
  useFetch((async () => response('outside range', {
    status: 416,
    headers: { 'Content-Range': 'bytes */10' },
  })))
  const res = new StreamResponse()
  await streamGoogleFile(file(), { range: 'bytes=20-30', res: res as unknown as Response })
  assert.equal(res.statusCode, 416)
  assert.equal(res.headers.get('content-range'), 'bytes */10')
  assert.deepEqual(res.jsonBody, { code: 'GOOGLE_FILE_STREAM_FAILED', message: 'outside range' })
})

test('discards provider error bodies without reading or exposing provider diagnostics', async () => {
  for (const status of [403, 416]) {
    let pulls = 0
    let cancellations = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(Buffer.from('secret provider body'))
        controller.close()
      },
      cancel() {
        cancellations++
        throw new Error('secret cancellation failure')
      },
    }, { highWaterMark: 0 })
    useFetch(async () => new globalThis.Response(body, {
      status,
      statusText: 'secret provider status',
      headers: { 'Content-Range': 'bytes 0-1/10' },
    }))
    const res = new StreamResponse()
    await streamGoogleFile(file(), { range: 'bytes=20-30', res: res as unknown as Response })
    assert.equal(res.statusCode, status)
    assert.equal(res.headers.get('content-range'), undefined)
    assert.deepEqual(res.jsonBody, {
      code: 'GOOGLE_FILE_STREAM_FAILED',
      message: status === 416 ? 'outside range' : 'Google Drive could not stream the file.',
    })
    assert.equal(pulls, 0)
    assert.equal(cancellations, 1)
  }
})

test('does not fall back to provider statusText when an error has no body', async () => {
  useFetch(async () => new globalThis.Response(null, { status: 503, statusText: 'secret provider status' }))
  const res = new StreamResponse()
  await streamGoogleFile(file(), { res: res as unknown as Response })
  assert.equal(res.statusCode, 503)
  assert.deepEqual(res.jsonBody, {
    code: 'GOOGLE_FILE_STREAM_FAILED',
    message: 'Google Drive could not stream the file.',
  })
})

test('does not wait for provider error cancellation after the client disconnects', async () => {
  let signal: AbortSignal | null | undefined
  const res = new StreamResponse()
  useFetch(async (_input, init) => {
    signal = init?.signal
    return new globalThis.Response(new ReadableStream<Uint8Array>({
      cancel() {
        res.destroy()
        return new Promise<void>(() => {})
      },
    }), { status: 503 })
  })
  await streamGoogleFile(file(), { res: res as unknown as Response })
  assert.equal(signal?.aborted, true)
  assert.equal(res.statusCode, undefined)
  assert.equal(res.chunks.length, 0)
}, 2000)

test('does not forward Range to Google native export and keeps the mapped type and extension', async () => {
  const requests: Array<{ url: string; range: string | null }> = []
  useFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    requests.push({ url: String(input), range: headers.get('range') })
    return response('%PDF', { status: 200 })
  }))
  const res = new StreamResponse()
  await streamGoogleFile(file({ mimeType: 'application/vnd.google-apps.document', name: 'Report' }), { range: 'bytes=0-3', res: res as unknown as Response, disposition: 'inline' })
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://www.googleapis.com/drive/v3/files/drive-file/export?mimeType=application%2Fpdf')
  assert.equal(requests[0].range, null)
  assert.equal(res.statusCode, 200)
  assert.equal(res.headers.get('content-type'), 'application/pdf')
  assert.match(res.headers.get('content-disposition')!, /^inline;.*Report\.pdf/)
  assert.equal(res.headers.get('content-range'), undefined)
  assert.equal(Buffer.concat(res.chunks).toString(), '%PDF')
})

test('aborts the upstream fetch when the client disconnects during header wait', async () => {
  let started!: () => void
  const fetchStarted = new Promise<void>(resolve => { started = resolve })
  let signal: AbortSignal | undefined
  useFetch(((_input: string | URL | Request, init?: RequestInit) => {
    signal = init?.signal as AbortSignal
    started()
    return new Promise<globalThis.Response>(() => {})
  }))
  const res = new StreamResponse()
  const pending = streamGoogleFile(file(), { range: 'bytes=0-9', res: res as unknown as Response })
  await fetchStarted
  res.destroy()
  await pending
  assert.equal(signal?.aborted, true)
  assert.equal(res.statusCode, undefined)
  assert.equal(res.chunks.length, 0)
})

test('cancels a fetch response that arrives after the client already disconnected', async () => {
  let started!: () => void
  const fetchStarted = new Promise<void>(resolve => { started = resolve })
  let resolveFetch!: (value: globalThis.Response) => void
  let cancelled = false
  let signalCancelled!: () => void
  const cancelledPromise = new Promise<void>(resolve => { signalCancelled = resolve })
  useFetch((() => {
    started()
    return new Promise<globalThis.Response>(resolve => { resolveFetch = resolve })
  }))
  const res = new StreamResponse()
  const pending = streamGoogleFile(file(), { res: res as unknown as Response })
  await fetchStarted
  res.destroy()
  await pending
  resolveFetch(new globalThis.Response(new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new Uint8Array([1])) },
    cancel() { cancelled = true; signalCancelled() },
  }), { status: 200 }))
  await cancelledPromise
  assert.equal(cancelled, true)
})

test('returns promptly when the client disconnects while credentials or headers are loading', async () => {
  let headersStarted!: () => void
  const loading = new Promise<void>(resolve => { headersStarted = resolve })
  let fetchCalls = 0
  const client = new sdk.auth.OAuth2()
  spyOn(client, 'getRequestHeaders').mockImplementation(() => {
      headersStarted()
      return new Promise(() => {})
  })
  spyOn(google, 'getAuthedGoogleClient').mockResolvedValue(client)
  useFetch(async () => { fetchCalls++; return response('unused') })
  const res = new StreamResponse()
  const pending = streamGoogleFile(file(), { res: res as unknown as Response })
  await loading
  res.destroy()
  await pending
  assert.equal(fetchCalls, 0)
  assert.equal(res.statusCode, undefined)
})

test('cancels the upstream body and stops reading when the client disconnects mid-transfer', async () => {
  let pulls = 0
  let cancelled = false
  let signalCancelled!: () => void
  const cancelledPromise = new Promise<void>(resolve => { signalCancelled = resolve })
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls++
      controller.enqueue(new Uint8Array(64 * 1024).fill(1))
    },
    cancel() {
      cancelled = true
      signalCancelled()
    },
  }, { highWaterMark: 1 })
  useFetch((async () => new globalThis.Response(body, {
    status: 200,
    headers: { 'Content-Length': String(64 * 1024 * 100) },
  })))

  const res = new StreamResponse({ holdFirst: true })
  const pending = streamGoogleFile(file(), { res: res as unknown as Response })
  await res.firstWrite
  res.destroy()
  await pending
  await cancelledPromise
  assert.equal(cancelled, true)
  const pullsAfterCancel = pulls
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(pulls, pullsAfterCancel)
})

test('respects downstream backpressure instead of buffering the full upstream response', async () => {
  const totalChunks = 20
  const chunkSize = 64 * 1024
  let pulls = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls >= totalChunks) {
        controller.close()
        return
      }
      pulls++
      controller.enqueue(new Uint8Array(chunkSize).fill(pulls % 256))
    },
  }, { highWaterMark: 1 })
  useFetch((async () => new globalThis.Response(body, {
    status: 200,
    headers: { 'Content-Length': String(totalChunks * chunkSize) },
  })))

  const res = new StreamResponse({ holdFirst: true })
  const pending = streamGoogleFile(file(), { res: res as unknown as Response })
  await res.firstWrite
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.ok(pulls < totalChunks, `expected upstream to pause, but pulled ${pulls} of ${totalChunks} chunks`)
  assert.ok(pulls <= 4, `expected bounded buffering, but pulled ${pulls} chunks`)

  res.releaseHeld()
  await pending
  assert.equal(pulls, totalChunks)
  assert.equal(Buffer.concat(res.chunks).length, totalChunks * chunkSize)
})
