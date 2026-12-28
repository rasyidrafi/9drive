import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request, type IncomingHttpHeaders, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import express from 'express'
import sharp from 'sharp'
import type { WorkerRouterDeps } from '../src/modules/media/worker.routes.js'
import type { MediaClaim } from '../src/modules/media/types.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const {
  createWorkerRouter, MAX_CAPACITY, MAX_FORMATS, MAX_RESULT_BYTES, SUPPORTED_FORMATS,
} = require('../src/modules/media/worker.routes.js') as typeof import('../src/modules/media/worker.routes.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const { HttpError } = require('../src/utils/http-error.js') as typeof import('../src/utils/http-error.js')
const { MEDIA_FORMATS } = require('../src/modules/media-renderer/renderer.js') as typeof import('../src/modules/media-renderer/renderer.js')

const JOB_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const LEASE = 'lease-for-test-only'
const TOKEN = 'valid-token'
const worker = { id: 'builtin', userId: null }

type Reply = {
  status: number
  headers: IncomingHttpHeaders
  body: Buffer
  text: string
  json: () => any
}

function call(
  port: number,
  method: string,
  path: string,
  options: { headers?: Record<string, string | string[]>; body?: Buffer | string; chunks?: Buffer[] } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let settled = false
    let responseStarted = false
    const finish = (res: IncomingMessage, chunks: Buffer[]) => {
      if (settled) return
      settled = true
      const body = Buffer.concat(chunks)
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body,
        text: body.toString('utf8'),
        json: () => JSON.parse(body.toString('utf8')),
      })
    }
    const req = request({
      host: '127.0.0.1', port, method, path, headers: options.headers, agent: false,
    }, (res) => {
      responseStarted = true
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
      res.on('end', () => finish(res, chunks))
      res.on('aborted', () => finish(res, chunks))
      res.on('error', (error) => { if (!settled) { settled = true; reject(error) } })
    })
    req.on('error', (error) => { if (!responseStarted && !settled) { settled = true; reject(error) } })
    if (options.chunks) {
      for (const chunk of options.chunks) req.write(chunk)
      req.end()
    } else if (options.body !== undefined) {
      req.end(options.body)
    } else {
      req.end()
    }
  })
}

async function serve(deps: WorkerRouterDeps) {
  const app = express()
  app.use(express.json({ limit: '1mb' }))
  app.use('/worker/v2/media', createWorkerRouter(deps))
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const { port } = server.address() as AddressInfo
  return (method: string, path: string, options?: Parameters<typeof call>[3]) =>
    call(port, method, `/worker/v2/media${path}`, options)
}

function makeDeps(overrides: Partial<WorkerRouterDeps> = {}) {
  const calls = {
    authenticate: [] as string[],
    heartbeat: [] as Array<[unknown, unknown, unknown]>,
    claim: [] as Array<[unknown]>,
    renew: [] as Array<[unknown, unknown, unknown]>,
    fail: [] as Array<[unknown, unknown, unknown, unknown]>,
    serveInput: [] as Array<[unknown, unknown, unknown, unknown]>,
    publish: [] as Array<[unknown, unknown, unknown, unknown]>,
  }
  const deps: WorkerRouterDeps = {
    authenticate: async (token) => {
      calls.authenticate.push(token)
      if (token === TOKEN) return worker
      throw new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.')
    },
    heartbeat: async ({ worker: identity, capacity, formats }) => {
      calls.heartbeat.push([identity, capacity, formats])
    },
    claim: async (identity) => {
      calls.claim.push([identity])
      return null
    },
    renew: async ({ worker: identity, id, lease }) => {
      calls.renew.push([identity, id, lease])
      return new Date('2026-01-02T03:04:05.000Z')
    },
    fail: async ({ worker: identity, id, lease, code }) => {
      calls.fail.push([identity, id, lease, code])
    },
    serveInput: async ({ req, res }, { worker: identity, id, lease }) => {
      calls.serveInput.push([identity, id, lease, req.headers.range])
      res.status(206)
      res.set('Content-Type', 'video/mp4')
      res.set('Content-Range', 'bytes 0-3/4')
      res.send(Buffer.from('abcd'))
    },
    publish: async ({ worker: identity, id, lease, data }) => {
      calls.publish.push([identity, id, lease, data])
    },
    ...overrides,
  }
  return { deps, calls }
}

function assertSafeHeaders(headers: IncomingHttpHeaders) {
  assert.equal(headers['cache-control'], 'private, no-store')
  assert.equal(headers['x-content-type-options'], 'nosniff')
  assert.match(String(headers.vary), /Authorization/)
  assert.match(String(headers.vary), /X-Worker-Lease/)
}

function assertError(reply: Reply, status: number, code: string) {
  assert.equal(reply.status, status)
  assert.equal(reply.json().code, code)
  assertSafeHeaders(reply.headers)
}

const jsonHeaders = (extra: Record<string, string | string[]> = {}) => ({
  Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json', ...extra,
})
const jobHeaders = (extra: Record<string, string | string[]> = {}) => ({
  Authorization: `Bearer ${TOKEN}`, 'X-Worker-Lease': LEASE, ...extra,
})

test('worker credentials are single strict bearer tokens checked before any work', async () => {
  const { deps, calls } = makeDeps()
  const post = await serve(deps)

  const missing = await post('POST', '/heartbeat', {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ capacity: 1, formats: ['image/png'] }),
  })
  assertError(missing, 401, 'MEDIA_AUTH_INVALID')
  assert.equal(missing.headers['www-authenticate'], 'Bearer')
  assert.equal(missing.text.includes(TOKEN), false)

  for (const authorization of [
    'Basic dXNlcjpwYXNz', 'Bearer', 'Bearer ', `Bearer  ${TOKEN}`,
    `Bearer ${'a'.repeat(513)}`, `Bearer ${TOKEN}, Bearer ${TOKEN}`, `Bearer ${TOKEN} extra`,
  ]) {
    const reply = await post('POST', '/claim', {
      headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: '{}',
    })
    assertError(reply, 401, 'MEDIA_AUTH_INVALID')
    assert.equal(reply.headers['www-authenticate'], 'Bearer')
  }

  const repeated = await post('POST', '/claim', {
    headers: { Authorization: [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`], 'Content-Type': 'application/json' },
    body: '{}',
  })
  assertError(repeated, 401, 'MEDIA_AUTH_INVALID')
  assert.equal(calls.claim.length, 0)

  for (const [method, path, options] of [
    ['POST', '/heartbeat', { headers: jsonHeaders(), body: JSON.stringify({ capacity: 1, formats: ['image/png'] }) }],
    ['POST', '/claim', { headers: jsonHeaders(), body: '{}' }],
    ['POST', `/jobs/${JOB_ID}/renew`, { headers: jobHeaders({ 'Content-Type': 'application/json' }), body: '{}' }],
    ['POST', `/jobs/${JOB_ID}/fail`, { headers: jobHeaders({ 'Content-Type': 'application/json' }), body: '{"code":"RENDER_FAILED"}' }],
    ['GET', `/jobs/${JOB_ID}/input`, { headers: jobHeaders() }],
    ['PUT', `/jobs/${JOB_ID}/result`, { headers: jobHeaders({ 'Content-Type': 'image/webp' }), body: Buffer.from('not-webp') }],
  ] as const) {
    const headers = { ...options.headers } as Record<string, string>
    delete headers.Authorization
    const reply = await post(method, path, { ...options, headers })
    assertError(reply, 401, 'MEDIA_AUTH_INVALID')
  }
  assert.deepEqual(calls.heartbeat, [])
  assert.deepEqual(calls.claim, [])
  assert.deepEqual(calls.renew, [])
  assert.deepEqual(calls.fail, [])
  assert.deepEqual(calls.serveInput, [])
  assert.deepEqual(calls.publish, [])

  // The scheme is case-insensitive but the token itself is opaque and passed intact.
  const lower = await post('POST', '/claim', {
    headers: { Authorization: `bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: '{}',
  })
  assert.equal(lower.status, 200)
  assert.deepEqual(lower.json(), { job: null })
  assert.deepEqual(calls.authenticate, [TOKEN])
  assert.deepEqual(calls.claim, [[worker]])

  const denied = makeDeps({ authenticate: async () => { throw new HttpError(401, 'MEDIA_AUTH_INVALID', 'No.') } })
  const withDenied = await serve(denied.deps)
  const rejected = await withDenied('POST', '/claim', {
    headers: jsonHeaders(), body: '{}',
  })
  assertError(rejected, 401, 'MEDIA_AUTH_INVALID')
  assert.equal(rejected.headers['www-authenticate'], 'Bearer')
})

test('heartbeat accepts only explicit supported MIME formats and bounded capacity', async () => {
  const { deps, calls } = makeDeps()
  const post = await serve(deps)

  assert.deepEqual([...SUPPORTED_FORMATS].sort(), [...new Set(MEDIA_FORMATS)].sort())
  assert.equal(MAX_FORMATS, SUPPORTED_FORMATS.length)

  const valid = await post('POST', '/heartbeat', {
    headers: jsonHeaders(), body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: 2, formats: ['image/jpeg', 'image/png', 'video/mp4'] } }),
  })
  assert.equal(valid.status, 204)
  assert.equal(valid.body.length, 0)
  assertSafeHeaders(valid.headers)
  assert.deepEqual(calls.heartbeat, [[worker, 2, ['image/jpeg', 'image/png', 'video/mp4']]])

  const all = await post('POST', '/heartbeat', {
    headers: jsonHeaders(), body: JSON.stringify({ protocolVersion: 2, capabilities: { concurrency: MAX_CAPACITY, formats: [...SUPPORTED_FORMATS] } }),
  })
  assert.equal(all.status, 204)
  assert.equal(calls.heartbeat.length, 2)

  const invalidBodies = [
    undefined,
    {},
    { capacity: 1 },
    { formats: ['image/png'] },
    { capacity: 0, formats: ['image/png'] },
    { capacity: -1, formats: ['image/png'] },
    { capacity: 1.5, formats: ['image/png'] },
    { capacity: MAX_CAPACITY + 1, formats: ['image/png'] },
    { capacity: '1', formats: ['image/png'] },
    { capacity: 1, formats: [] },
    { capacity: 1, formats: ['*/*'] },
    { capacity: 1, formats: ['image/*'] },
    { capacity: 1, formats: ['video/*'] },
    { capacity: 1, formats: ['image'] },
    { capacity: 1, formats: ['video'] },
    { capacity: 1, formats: ['image.thumbnail'] },
    { capacity: 1, formats: ['video.thumbnail'] },
    { capacity: 1, formats: ['IMAGE/PNG'] },
    { capacity: 1, formats: ['image/svg+xml'] },
    { capacity: 1, formats: ['image/png', 'image/png'] },
    { capacity: 1, formats: ['image/png', 7] },
    { capacity: 1, formats: [null] },
    { capacity: 1, formats: ['image/png'], extra: true },
    { capacity: 1, formats: [...SUPPORTED_FORMATS, 'image/png'] },
  ]
  for (const body of invalidBodies) {
    const reply = await post('POST', '/heartbeat', {
      headers: jsonHeaders(), body: body === undefined ? undefined : JSON.stringify({ protocolVersion: 2, capabilities: { ...body, concurrency: 'capacity' in body ? body.capacity : undefined, capacity: undefined } }),
    })
    assertError(reply, 400, 'VALIDATION_ERROR')
  }
  for (const [headers, body] of [
    [{ Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'text/plain' }, JSON.stringify({ capacity: 1, formats: ['image/png'] })],
    [{ Authorization: `Bearer ${TOKEN}` }, JSON.stringify({ capacity: 1, formats: ['image/png'] })],
  ] as const) {
    const reply = await post('POST', '/heartbeat', { headers, body })
    assertError(reply, 400, 'VALIDATION_ERROR')
  }
  assert.equal(calls.heartbeat.length, 2)
})

test('claim and renew strictly validate payloads and serialize only protocol fields', async () => {
  const claim: MediaClaim = {
    id: JOB_ID, task: 'image.thumbnail', lease: LEASE, expiresAt: '2026-01-02T03:04:05.000Z',
    mimeType: 'image/png', sizeBytes: '12', profileVersion: 1,
  }
  let provided: MediaClaim | null = claim
  const tracked = makeDeps()
  const { calls } = tracked
  const deps: WorkerRouterDeps = {
    ...tracked.deps,
    claim: async (identity) => { calls.claim.push([identity]); return provided },
  }
  const post = await serve(deps)

  const claimed = await post('POST', '/claim', { headers: jsonHeaders(), body: '{}' })
  assert.equal(claimed.status, 200)
  assert.deepEqual(claimed.json(), { job: { id: claim.id, task: claim.task, leaseToken: claim.lease, leaseExpiresAt: claim.expiresAt, mimeType: claim.mimeType, sizeBytes: claim.sizeBytes, profileVersion: claim.profileVersion } })
  assertSafeHeaders(claimed.headers)
  assert.deepEqual(calls.claim, [[worker]])

  provided = null
  const empty = await post('POST', '/claim', { headers: jsonHeaders() })
  assert.equal(empty.status, 200)
  assert.deepEqual(empty.json(), { job: null })

  for (const body of ['[]', '{"waitSeconds":1}', '{"userId":"other"}', '""', 'null']) {
    const reply = await post('POST', '/claim', { headers: jsonHeaders(), body })
    assert.ok(reply.status === 400, `${body}: ${reply.status} ${reply.text}`)
    assert.ok(['VALIDATION_ERROR', 'INVALID_REQUEST'].includes(reply.json().code), reply.text)
  }

  const renewed = await post('POST', `/jobs/${JOB_ID}/renew`, {
    headers: jobHeaders({ 'Content-Type': 'application/json' }), body: '{}',
  })
  assert.equal(renewed.status, 200)
  assert.deepEqual(renewed.json(), { expiresAt: '2026-01-02T03:04:05.000Z' })
  assert.deepEqual(calls.renew, [[worker, JOB_ID, LEASE]])

  const renewedWithoutBody = await post('POST', `/jobs/${JOB_ID}/renew`, { headers: jobHeaders() })
  assert.equal(renewedWithoutBody.status, 200)
  assert.equal(calls.renew.length, 2)

  for (const body of ['{"extra":1}', '[]', 'null']) {
    const reply = await post('POST', `/jobs/${JOB_ID}/renew`, {
      headers: jobHeaders({ 'Content-Type': 'application/json' }), body,
    })
    assert.ok(reply.status === 400, `${body}: ${reply.status}`)
  }
  assert.equal(calls.renew.length, 2)

  const claimedError = makeDeps({
    claim: async () => { throw new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.') },
  })
  const failing = await serve(claimedError.deps)
  const reply = await failing('POST', '/claim', { headers: jsonHeaders(), body: '{}' })
  assertError(reply, 401, 'MEDIA_AUTH_INVALID')
  assert.equal(reply.headers['www-authenticate'], 'Bearer')
})

test('job routes require canonical job ids and one lease header, never a URL lease', async () => {
  const { deps, calls } = makeDeps()
  const serveRoutes = await serve(deps)
  const routes = [
    ['POST', 'renew', { 'Content-Type': 'application/json' }, '{}'],
    ['POST', 'fail', { 'Content-Type': 'application/json' }, '{"code":"RENDER_FAILED"}'],
    ['GET', 'input', {}, undefined],
    ['PUT', 'result', { 'Content-Type': 'image/webp' }, Buffer.from('not-webp')],
  ] as const

  for (const id of ['not-a-uuid', JOB_ID.toUpperCase(), `${JOB_ID}x`, '..%2Fetc']) {
    for (const [method, action, headers, body] of routes) {
      const reply = await serveRoutes(method, `/jobs/${id}/${action}`, { headers: jobHeaders(headers), body })
      assertError(reply, 404, 'NOT_FOUND')
    }
  }
  assert.deepEqual(calls.renew, [])
  assert.deepEqual(calls.fail, [])
  assert.deepEqual(calls.serveInput, [])
  assert.deepEqual(calls.publish, [])

  for (const [method, action, headers, body] of routes) {
    const missing = await serveRoutes(method, `/jobs/${JOB_ID}/${action}`, { headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, body })
    assertError(missing, 409, 'LEASE_STALE')
    const legacy = await serveRoutes(method, `/jobs/${JOB_ID}/${action}`, {
      headers: { Authorization: `Bearer ${TOKEN}`, 'X-Media-Lease': LEASE, ...headers }, body,
    })
    assertError(legacy, 409, 'LEASE_STALE')
    const query = await serveRoutes(method, `/jobs/${JOB_ID}/${action}?lease=${LEASE}`, {
      headers: { Authorization: `Bearer ${TOKEN}`, ...headers }, body,
    })
    assertError(query, 409, 'LEASE_STALE')
    const bodyLease = await serveRoutes(method, `/jobs/${JOB_ID}/${action}`, {
      headers: { Authorization: `Bearer ${TOKEN}`, ...headers },
      body: action === 'renew' ? JSON.stringify({ lease: LEASE }) : body,
    })
    assertError(bodyLease, 409, 'LEASE_STALE')
    for (const lease of ['', 'bad lease', 'a'.repeat(513), 'bad\tlease']) {
      const bad = await serveRoutes(method, `/jobs/${JOB_ID}/${action}`, {
        headers: jobHeaders({ ...headers, 'X-Worker-Lease': lease }), body,
      })
      assertError(bad, 409, 'LEASE_STALE')
    }
  }
  assert.deepEqual(calls.renew, [])
  assert.deepEqual(calls.fail, [])
  assert.deepEqual(calls.serveInput, [])
  assert.deepEqual(calls.publish, [])

  const repeated = await serveRoutes('POST', `/jobs/${JOB_ID}/renew`, {
    headers: jobHeaders({
      'Content-Type': 'application/json', 'X-Worker-Lease': [LEASE, LEASE],
    }), body: '{}',
  })
  assertError(repeated, 409, 'LEASE_STALE')
  assert.equal(calls.renew.length, 0)

  const longLease = 'a'.repeat(512)
  const allowed = await serveRoutes('POST', `/jobs/${JOB_ID}/renew`, {
    headers: jobHeaders({ 'Content-Type': 'application/json', 'X-Worker-Lease': longLease }), body: '{}',
  })
  assert.equal(allowed.status, 200)
  assert.deepEqual(calls.renew, [[worker, JOB_ID, longLease]])
})

test('native cancel and retry require an empty body and a worker lease', async () => {
  const { deps, calls } = makeDeps()
  const post = await serve(deps)
  for (const action of ['cancel', 'retry']) {
    const invalid = await post('POST', `/jobs/${JOB_ID}/${action}`, {
      headers: jobHeaders({ 'Content-Type': 'application/json' }), body: '{"extra":true}',
    })
    assert.equal(invalid.status, 400)
    const response = await post('POST', `/jobs/${JOB_ID}/${action}`, {
      headers: jobHeaders({ 'Content-Type': 'application/json' }), body: '{}',
    })
    assert.equal(response.status, 204)
  }
  assert.deepEqual(calls.fail, [[worker, JOB_ID, LEASE, 'WORKER_CANCELLED'], [worker, JOB_ID, LEASE, 'TEMPORARY']])
})

test('input delegates authorized range reads and propagates safe errors', async () => {
  const { deps, calls } = makeDeps()
  const serveInput = await serve(deps)
  const reply = await serveInput('GET', `/jobs/${JOB_ID}/input`, {
    headers: jobHeaders({ Range: 'bytes=0-3' }),
  })
  assert.equal(reply.status, 206)
  assert.equal(reply.text, 'abcd')
  assert.equal(reply.headers['content-range'], 'bytes 0-3/4')
  assert.deepEqual(calls.serveInput, [[worker, JOB_ID, LEASE, 'bytes=0-3']])

  const throwing = makeDeps({
    serveInput: async () => { throw new HttpError(416, 'MEDIA_INVALID_RANGE', 'The requested range is not satisfiable.') },
  })
  const withThrow = await serve(throwing.deps)
  const rangeError = await withThrow('GET', `/jobs/${JOB_ID}/input`, {
    headers: jobHeaders({ Range: 'bytes=9-' }),
  })
  assertError(rangeError, 416, 'MEDIA_INVALID_RANGE')

  const unauthorized = makeDeps({
    serveInput: async () => { throw new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.') },
  })
  const withUnauthorized = await serve(unauthorized.deps)
  const authError = await withUnauthorized('GET', `/jobs/${JOB_ID}/input`, { headers: jobHeaders() })
  assertError(authError, 401, 'MEDIA_AUTH_INVALID')
  assert.equal(authError.headers['www-authenticate'], 'Bearer')
})

test('fail validates bounded uppercase codes and reports nothing on invalid input', async () => {
  const { deps, calls } = makeDeps()
  const post = await serve(deps)
  const valid = await post('POST', `/jobs/${JOB_ID}/fail`, {
    headers: jobHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ code: 'RENDER_FAILED' }),
  })
  assert.equal(valid.status, 204)
  assert.equal(valid.body.length, 0)
  assert.deepEqual(calls.fail, [[worker, JOB_ID, LEASE, 'RENDER_FAILED']])

  const maxCode = `A${'B'.repeat(47)}`
  const max = await post('POST', `/jobs/${JOB_ID}/fail`, {
    headers: jobHeaders({ 'Content-Type': 'application/json' }), body: JSON.stringify({ code: maxCode }),
  })
  assert.equal(max.status, 204)
  assert.equal(calls.fail.length, 2)

  for (const body of [
    undefined, '{}', '[]', JSON.stringify({ code: '' }), JSON.stringify({ code: 'render_failed' }),
    JSON.stringify({ code: 'A'.repeat(49) }), JSON.stringify({ code: 'BAD-CODE' }),
    JSON.stringify({ code: '1CODE' }), JSON.stringify({ code: 'OK', extra: true }),
  ]) {
    const reply = await post('POST', `/jobs/${JOB_ID}/fail`, {
      headers: jobHeaders({ 'Content-Type': 'application/json' }), body,
    })
    assertError(reply, 400, 'VALIDATION_ERROR')
  }
  assert.equal(calls.fail.length, 2)
})

test('result upload uses bounded raw parsing and validates type, encoding, WebP and size', async () => {
  const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } }).webp().toBuffer()
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'green' } }).png().toBuffer()
  const { deps, calls } = makeDeps()
  const put = await serve(deps)
  const resultPath = `/jobs/${JOB_ID}/result`
  const resultHeaders = (extra: Record<string, string | string[]> = {}) =>
    jobHeaders({ 'Content-Type': 'image/webp', ...extra })

  const ok = await put('PUT', resultPath, { headers: resultHeaders(), body: webp })
  assert.equal(ok.status, 204)
  assert.equal(ok.body.length, 0)
  assertSafeHeaders(ok.headers)
  assert.equal(calls.publish.length, 1)
  const [identity, id, lease, data] = calls.publish[0] as [unknown, unknown, unknown, Buffer]
  assert.deepEqual([identity, id, lease], [worker, JOB_ID, LEASE])
  assert.equal(Buffer.compare(data, webp), 0)

  const mixedCase = await put('PUT', resultPath, { headers: resultHeaders({ 'Content-Type': 'Image/WebP' }), body: webp })
  assert.equal(mixedCase.status, 204)
  assert.equal(calls.publish.length, 2)

  const identityEncoding = await put('PUT', resultPath, { headers: resultHeaders({ 'Content-Encoding': 'identity' }), body: webp })
  assert.equal(identityEncoding.status, 204)
  assert.equal(calls.publish.length, 3)

  for (const [headers, body, status, code] of [
    [resultHeaders({ 'Content-Type': 'image/png' }), png, 415, 'MEDIA_UNSUPPORTED'],
    [resultHeaders({ 'Content-Type': 'application/octet-stream' }), webp, 415, 'MEDIA_UNSUPPORTED'],
    [resultHeaders({ 'Content-Type': 'image/webp; charset=utf-8' }), webp, 415, 'MEDIA_UNSUPPORTED'],
    [jobHeaders(), webp, 415, 'MEDIA_UNSUPPORTED'],
    [resultHeaders({ 'Content-Encoding': 'gzip' }), webp, 415, 'MEDIA_UNSUPPORTED'],
    [resultHeaders(), png, 400, 'MEDIA_INVALID_RESULT'],
    [resultHeaders(), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 400, 'MEDIA_INVALID_RESULT'],
    [resultHeaders(), Buffer.from('RIFF1234NOPE'), 400, 'MEDIA_INVALID_RESULT'],
    [resultHeaders(), Buffer.alloc(0), 400, 'MEDIA_INVALID_RESULT'],
  ] as const) {
    const reply = await put('PUT', resultPath, { headers, body: body as Buffer })
    assertError(reply, status, code)
  }
  assert.equal(calls.publish.length, 3)

  const max = Buffer.alloc(MAX_RESULT_BYTES)
  max.write('RIFF', 0, 'ascii')
  max.writeUInt32LE(MAX_RESULT_BYTES - 8, 4)
  max.write('WEBP', 8, 'ascii')
  const boundary = await put('PUT', resultPath, { headers: resultHeaders(), body: max })
  assert.equal(boundary.status, 204)
  assert.equal(calls.publish.length, 4)

  const over = Buffer.concat([max, Buffer.from('x')])
  const tooLarge = await put('PUT', resultPath, {
    headers: resultHeaders({ 'Content-Length': String(over.length) }), body: over,
  })
  assertError(tooLarge, 413, 'MEDIA_RESULT_TOO_LARGE')
  assert.equal(calls.publish.length, 4)

  const chunked = await put('PUT', resultPath, {
    headers: resultHeaders({ 'Transfer-Encoding': 'chunked' }),
    chunks: [max.subarray(0, 1024 * 1024), max.subarray(1024 * 1024), Buffer.from('x')],
  })
  assertError(chunked, 413, 'MEDIA_RESULT_TOO_LARGE')
  assert.equal(calls.publish.length, 4)

  const badAuth = await put('PUT', resultPath, {
    headers: { 'Content-Type': 'image/png' },
    body: Buffer.from('x'),
  })
  assertError(badAuth, 401, 'MEDIA_AUTH_INVALID')
})

test('accepts optional original dimensions and ignores malformed metadata', async () => {
  const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).webp().toBuffer()
  const dimensions: unknown[] = []
  const { deps } = makeDeps({ publish: async (result) => { dimensions.push(result.dimensions) } })
  const put = await serve(deps)
  for (const value of ['1920x1080', '0x1080', '1920x100001', '1920x1080, 1x1']) {
    const reply = await put('PUT', `/jobs/${JOB_ID}/result`, {
      headers: jobHeaders({ 'Content-Type': 'image/webp', 'X-9Drive-Dimensions': value }), body: webp,
    })
    assert.equal(reply.status, 204)
  }
  assert.deepEqual(dimensions, [{ width: 1920, height: 1080 }, undefined, undefined, undefined])
})

test('result publishing errors are safe and retain lease/auth semantics', async () => {
  const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'blue' } }).webp().toBuffer()
  for (const error of [
    new HttpError(409, 'MEDIA_LEASE_STALE', 'Media lease is no longer valid.'),
    new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.'),
    new HttpError(503, 'MEDIA_STORAGE_UNAVAILABLE', 'Media output storage is not configured.'),
  ]) {
    const { deps } = makeDeps({ publish: async () => { throw error } })
    const put = await serve(deps)
    const reply = await put('PUT', `/jobs/${JOB_ID}/result`, {
      headers: jobHeaders({ 'Content-Type': 'image/webp' }), body: webp,
    })
    assertError(reply, error.status, error.code)
    if (error.status === 401) assert.equal(reply.headers['www-authenticate'], 'Bearer')
  }
})

test('unknown worker routes and wrong methods return safe JSON 404', async () => {
  const { deps } = makeDeps()
  const requestRoute = await serve(deps)
  for (const [method, path] of [
    ['GET', '/heartbeat'], ['POST', '/unknown'], ['DELETE', '/claim'], ['GET', `/jobs/${JOB_ID}/result`],
  ] as const) {
    const reply = await requestRoute(method, path, { headers: jsonHeaders(), body: method === 'POST' ? '{}' : undefined })
    assertError(reply, 404, 'NOT_FOUND')
    assert.equal(reply.text.includes('Error'), false)
  }
})
