import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { Request, Response } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { HttpError } = require('../src/utils/http-error.js')
const { ZodError } = require('zod')
const tracker = require('../src/modules/operations/operations.tracker.js')
const { operationsRouter, resetStorageHealthCacheForTests } = require('../src/modules/operations/operations.routes.js')

// Isolated suite: no listener, no database, no secrets beyond the throwaway
// env above. Prisma is replaced with hand-rolled stand-ins that honour the
// exact clauses the operations routes rely on (session lookup, user role,
// bounded connected-account scan, and the readiness $queryRaw probe), so
// auth, timeout, caching, and redaction behaviour is exercised as it would
// against MySQL. The tracker counters live in one module instance shared by
// every test in this file, so each test resets them first.

const okUser = { id: 'admin', role: 'admin', status: 'active' }
const plainUser = { id: 'user', role: 'user', status: 'active' }

let dbProbe: 'ok' | 'fail' | 'hang' = 'ok'
let accountRows: Array<{ status: string; lastError: string | null; storageAccount: { lastSyncedAt: Date | null } | null }> = []
let userRow: typeof okUser | null = okUser
let failStorage = false
let accountScanCalls = 0

function reset() {
  tracker.resetOperationsForTests()
  resetStorageHealthCacheForTests()
  dbProbe = 'ok'
  failStorage = false
  accountRows = []
  userRow = okUser
  accountScanCalls = 0
  let sequence = 0
  tracker.setRequestIdGenerator(() => `req-${++sequence}`)
}

Reflect.set(prisma.userSession, 'findUnique', async ({ where }: any) => {
  // Sessions for the fixtures below never expire and are never revoked.
  if (!where?.id) return null
  return { expiresAt: new Date(Date.now() + 60_000), revokedAt: null }
})

Reflect.set(prisma.user, 'findUnique', async () => userRow)

Reflect.set(prisma.connectedAccount, 'findMany', async (args: any) => {
  accountScanCalls += 1
  if (failStorage) throw new Error('internal detail')
  // Honour the bounded scan the route promises: status filter, select-only
  // fields (never email/tokens/provider account ids), and a hard take.
  assert.equal(args.where.status, 'connected')
  assert.equal(args.select.status, true)
  assert.equal(args.select.lastError, true)
  assert.equal(args.select.storageAccount.select.lastSyncedAt, true)
  assert.ok(Number.isInteger(args.take) && args.take > 0 && args.take <= 1000)
  assert.equal(args.orderBy.updatedAt, 'desc')
  return accountRows.filter((row) => row.status === 'connected').slice(0, args.take)
})

const originalQueryRaw = prisma.$queryRaw
Reflect.set(prisma, '$queryRaw', async (..._args: any[]) => {
  if (dbProbe === 'ok') return [{ '1': 1 }]
  if (dbProbe === 'fail') throw new Error('mysql://secret-user:secret-pass@db.internal:3306/private')
  // 'hang': never resolves, so only the readiness timeout can answer.
  return new Promise(() => undefined)
})

// --- Small express harness -------------------------------------------------

class FakeResponse extends EventEmitter {
  statusCode = 200
  headersSent = false
  headers = new Map<string, string>()
  body: any

  setHeader(name: string, value: string) { this.headers.set(name.toLowerCase(), value); return this }
  getHeader(name: string) { return this.headers.get(name.toLowerCase()) }
  status(code: number) { this.statusCode = code; return this }
  json(payload: any) {
    this.body = payload
    this.headersSent = true
    // Express flushes 'finish' after the response is written; the tracker
    // counts on it, so emit on the next tick like a real socket would.
    queueMicrotask(() => this.emit('finish'))
    return this
  }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

function fakeReq(over: { method?: string; url?: string; headers?: Record<string, string>; route?: { path: string } } = {}) {
  const url = over.url ?? '/ready'
  const headers = over.headers ?? {}
  return {
    method: over.method ?? 'GET',
    url,
    path: url.split('?')[0],
    query: {},
    params: {},
    route: over.route,
    header: (name: string) => headers[name.toLowerCase()],
    get: (name: string) => headers[name.toLowerCase()],
  } as unknown as Request
}

function runRouter(method: string, url: string, opts: { headers?: Record<string, string>; route?: { path: string } } = {}) {
  return new Promise<{ status: number; body: any; res: FakeResponse }>((resolve, reject) => {
    const req = fakeReq({ method, url, headers: opts.headers, route: opts.route })
    const res = new FakeResponse()
    const finish = () => resolve({ status: res.statusCode, body: res.body, res })
    // errorMiddleware is the terminal handler in app.ts; mirror that here so
    // errors thrown by a route land exactly as they would in production.
    const next = (error?: any) => {
      if (!error) return reject(new Error(`Unexpected next() for ${method} ${url}`))
      errorMiddleware(error, req, res, () => reject(error))
      return tick().then(finish)
    }
    const originalJson = res.json.bind(res)
    res.json = ((payload: any) => { const out = originalJson(payload); queueMicrotask(finish); return out }) as typeof res.json
    operationsRouter(req, res as unknown as Response, next)
  })
}

const authHeaders = (userId: string) => ({
  authorization: `Bearer ${signAccessToken({ sub: userId, sid: 'session' })}`,
})

// --- Readiness -------------------------------------------------------------

test('GET /ready is public and returns generic ok when the database answers', async () => {
  reset()
  const { status, body } = await runRouter('GET', '/ready')
  assert.equal(status, 200)
  assert.deepEqual(body, { status: 'ok' })
})

test('GET /ready fails closed with a generic 503 on database error, leaking nothing', async () => {
  reset()
  dbProbe = 'fail'
  const { status, body } = await runRouter('GET', '/ready')
  assert.equal(status, 503)
  assert.deepEqual(body, { status: 'error' })
  const serialized = JSON.stringify(body)
  assert.ok(!serialized.includes('secret'), 'readiness must not leak the probe failure')
  assert.ok(!serialized.includes('mysql'), 'readiness must not leak connection details')
})

test('GET /ready is time-bounded: a hung probe still answers 503 quickly', async () => {
  reset()
  dbProbe = 'hang'
  const started = Date.now()
  const { status, body } = await runRouter('GET', '/ready')
  assert.equal(status, 503)
  assert.deepEqual(body, { status: 'error' })
  assert.ok(Date.now() - started < 5000, 'readiness must not wait on a hung database')
})

// --- System health auth ----------------------------------------------------

test('GET /system/health requires auth, then admin', async () => {
  reset()
  const unauthenticated = await runRouter('GET', '/system/health')
  assert.equal(unauthenticated.status, 401)
  assert.equal(unauthenticated.body.code, 'AUTH_REQUIRED')

  userRow = plainUser
  const forbidden = await runRouter('GET', '/system/health', { headers: authHeaders('user') })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body.code, 'ADMIN_REQUIRED')

  userRow = null
  const missing = await runRouter('GET', '/system/health', { headers: authHeaders('ghost') })
  assert.equal(missing.status, 403)
})

// --- System health payload -------------------------------------------------

test('GET /system/health reports ok with bounded counters and no account data', async () => {
  reset()
  accountRows = [
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: new Date() } },
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: new Date() } },
  ]
  const { status, body } = await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  assert.equal(status, 200)
  assert.equal(body.status, 'ok')
  assert.equal(body.database, 'ok')
  assert.ok(Number.isInteger(body.uptimeSeconds) && body.uptimeSeconds >= 0)
  assert.equal(typeof body.requests, 'number')
  assert.equal(typeof body.errors, 'number')
  assert.deepEqual(body.storage, { connected: 2, unhealthy: 0, stale: 0 })
  assert.deepEqual(body.recentErrors, [])
  // Exact key set: nothing extra leaks (no emails, ids, or provider data).
  assert.deepEqual(Object.keys(body).sort(), ['database', 'errors', 'recentErrors', 'requests', 'status', 'storage', 'uptimeSeconds'])
  assert.deepEqual(Object.keys(body.storage).sort(), ['connected', 'stale', 'unhealthy'])
})

test('storage summary counts stale and unhealthy from lastError/lastSyncedAt only', async () => {
  reset()
  const now = Date.now()
  const fresh = new Date(now)
  const old = new Date(now - 60 * 60_000)
  accountRows = [
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: fresh } },
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: old } },
    { status: 'connected', lastError: 'quota sync failed', storageAccount: { lastSyncedAt: fresh } },
    { status: 'connected', lastError: 'auth expired', storageAccount: { lastSyncedAt: old } },
    { status: 'connected', lastError: 'auth expired', storageAccount: null },
    { status: 'disconnected', lastError: 'auth expired', storageAccount: null },
  ]
  const { status, body } = await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  assert.equal(status, 200)
  assert.deepEqual(body.storage, { connected: 5, unhealthy: 2, stale: 4 })
  assert.equal(body.status, 'degraded', 'unhealthy storage degrades the report')
  assert.equal(body.database, 'ok')
})

test('a database outage degrades system health but the report still answers 200', async () => {
  reset()
  dbProbe = 'fail'
  accountRows = [{ status: 'connected', lastError: null, storageAccount: { lastSyncedAt: new Date() } }]
  const { status, body } = await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  assert.equal(status, 200)
  assert.equal(body.status, 'degraded')
  assert.equal(body.database, 'error')
  assert.deepEqual(body.storage, { connected: 1, unhealthy: 0, stale: 0 })
})

test('storage summary is cached briefly instead of scanning on every call', async () => {
  reset()
  accountRows = [{ status: 'connected', lastError: null, storageAccount: { lastSyncedAt: new Date() } }]
  await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  assert.equal(accountScanCalls, 1, 'the second call within the TTL must reuse the cache')
})

test('summarizeStorageHealth treats missing or old syncs as stale and errored+stale as unhealthy', () => {
  const now = Date.now()
  const rows = [
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: new Date(now) } },
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: null } },
    { status: 'connected', lastError: null, storageAccount: null },
    { status: 'connected', lastError: null, storageAccount: { lastSyncedAt: new Date(now - 16 * 60_000) } },
    { status: 'connected', lastError: 'boom', storageAccount: { lastSyncedAt: new Date(now) } },
    { status: 'connected', lastError: 'boom', storageAccount: null },
    { status: 'disconnected', lastError: 'boom', storageAccount: null },
  ]
  assert.deepEqual(
    tracker.summarizeStorageHealth(rows, now),
    { connected: 6, unhealthy: 1, stale: 5 },
  )
})

// --- Request observation & error tracking ----------------------------------

test('observeRequests assigns an id, counts each request once, and ignores double mounting', async () => {
  reset()
  const req = fakeReq({ url: '/files/123?token=secret-share-token' }) as any
  const res = new FakeResponse()
  let passed = false
  tracker.observeRequests(req, res as unknown as Response, () => { passed = true })
  assert.ok(passed)
  assert.equal(tracker.getRequestId(req), 'req-1')
  assert.equal(res.getHeader('x-request-id'), 'req-1')

  // A second mount on the same request must not re-count or re-label it.
  tracker.observeRequests(req, res as unknown as Response, () => undefined)
  assert.equal(tracker.getRequestId(req), 'req-1')

  res.status(200).json({ ok: true })
  await tick()
  await tick()
  const snapshot = tracker.getOperationsSnapshot()
  assert.equal(snapshot.requests, 1)
  assert.equal(snapshot.errors, 0)
  assert.deepEqual(snapshot.recentErrors, [])
})

test('observeRequests retains only 5xx outcomes, with the route pattern and never the raw URL', async () => {
  reset()
  const secretPath = '/public/files/secret-share-token?download=1'
  const req = fakeReq({ method: 'GET', url: secretPath, route: { path: '/public/files/:token' } }) as any
  const res = new FakeResponse()
  tracker.observeRequests(req, res as unknown as Response, () => undefined)
  res.status(500).json({ code: 'INTERNAL_SERVER_ERROR' })
  await tick(); await tick()

  const snapshot = tracker.getOperationsSnapshot()
  assert.equal(snapshot.requests, 1)
  assert.equal(snapshot.errors, 1)
  assert.equal(snapshot.recentErrors.length, 1)
  const [entry] = snapshot.recentErrors
  assert.equal(entry.method, 'GET')
  assert.equal(entry.route, '/public/files/:token')
  assert.equal(entry.status, 500)
  assert.equal(entry.requestId, 'req-1')
  assert.ok(!Number.isNaN(Date.parse(entry.at)))
  assert.ok(!JSON.stringify(entry).includes('secret-share-token'), 'recent errors must never contain share tokens')

  // A 4xx through the same machinery is counted as a request, not an error.
  const clientReq = fakeReq({ url: '/files/123' }) as any
  const clientRes = new FakeResponse()
  tracker.observeRequests(clientReq, clientRes as unknown as Response, () => undefined)
  clientRes.status(404).json({ code: 'NOT_FOUND' })
  await tick(); await tick()
  const after = tracker.getOperationsSnapshot()
  assert.equal(after.requests, 2)
  assert.equal(after.errors, 1)
  assert.equal(after.recentErrors.length, 1)
})

test('unhandled errors are recorded once by the error middleware, even with the observer mounted', async () => {
  reset()
  const req = fakeReq({ method: 'POST', url: '/uploads?token=hunter2', route: { path: '/uploads' } }) as any
  const res = new FakeResponse()
  tracker.observeRequests(req, res as unknown as Response, () => undefined)

  errorMiddleware(new Error('boom at mysql://root:hunter2@db.internal'), req, res as unknown as Response, () => assert.fail('must not delegate when headers are unsent'))
  await tick(); await tick()

  assert.equal(res.statusCode, 500)
  assert.deepEqual(res.body, { code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error.' })
  const snapshot = tracker.getOperationsSnapshot()
  assert.equal(snapshot.requests, 1)
  assert.equal(snapshot.errors, 1, 'middleware-recorded errors must not be double-counted by the observer')
  assert.equal(snapshot.recentErrors.length, 1)
  assert.equal(snapshot.recentErrors[0].route, '/uploads')
  assert.equal(snapshot.recentErrors[0].requestId, 'req-1')
  assert.ok(!JSON.stringify(snapshot.recentErrors).includes('hunter2'), 'recorded errors must be redacted')
})

test('expected client errors are answered but never recorded as server errors', async () => {
  reset()
  const cases: Array<{ make: () => any; status: number; code: string }> = [
    { make: () => new HttpError(404, 'NOT_FOUND', 'Missing.'), status: 404, code: 'NOT_FOUND' },
    { make: () => new ZodError([{ code: 'invalid_type', expected: 'string', received: 'number', path: ['q'], message: 'Expected string' }]), status: 400, code: 'VALIDATION_ERROR' },
  ]
  for (const { make, status, code } of cases) {
    const req = fakeReq({ url: '/files' }) as any
    const res = new FakeResponse()
    tracker.observeRequests(req, res as unknown as Response, () => undefined)
    errorMiddleware(make(), req, res as unknown as Response, () => assert.fail('must not delegate'))
    assert.equal(res.statusCode, status)
    assert.equal(res.body.code, code)
    await tick(); await tick()
  }
  const snapshot = tracker.getOperationsSnapshot()
  assert.equal(snapshot.requests, 2)
  assert.equal(snapshot.errors, 0)
  assert.deepEqual(snapshot.recentErrors, [])
})

test('recorded server errors appear in /system/health, newest first, capped and redacted', async () => {
  reset()
  // Drive the same path the app uses: observer + error middleware.
  for (let i = 1; i <= 3; i += 1) {
    const req = fakeReq({ method: 'GET', url: `/files/${i}?token=secret${i}`, route: { path: '/files/:id' } }) as any
    const res = new FakeResponse()
    tracker.observeRequests(req, res as unknown as Response, () => undefined)
    errorMiddleware(new Error(`failure ${i}`), req, res as unknown as Response, () => assert.fail('must not delegate'))
    await tick(); await tick()
  }

  failStorage = false
  accountRows = []
  const { status, body } = await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  assert.equal(status, 200)
  assert.equal(body.errors, 3)
  assert.equal(body.recentErrors.length, 3)
  assert.deepEqual(body.recentErrors.map((e: any) => e.requestId), ['req-3', 'req-2', 'req-1'])
  for (const entry of body.recentErrors) {
    assert.deepEqual(Object.keys(entry).sort(), ['at', 'error', 'method', 'requestId', 'route', 'status'])
    assert.equal(entry.route, '/files/:id')
    assert.equal(entry.status, 500)
  }
  const serialized = JSON.stringify(body.recentErrors)
  assert.ok(!serialized.includes('secret'), 'health errors must never contain tokens from URLs')
  assert.ok(!serialized.includes('/files/1'), 'health errors must use route patterns, not concrete paths')
})

test('the recent-error ring is bounded at MAX_RECENT_ERRORS', async () => {
  reset()
  for (let i = 1; i <= tracker.MAX_RECENT_ERRORS + 10; i += 1) {
    const req = fakeReq({ method: 'GET', url: `/files/${i}`, route: { path: '/files/:id' } }) as any
    const res = new FakeResponse()
    tracker.observeRequests(req, res as unknown as Response, () => undefined)
    errorMiddleware(new Error(`failure ${i}`), req, res as unknown as Response, () => assert.fail('must not delegate'))
    await tick()
  }
  const snapshot = tracker.getOperationsSnapshot()
  assert.equal(snapshot.errors, tracker.MAX_RECENT_ERRORS + 10, 'the counter keeps counting past the ring size')
  assert.equal(snapshot.recentErrors.length, tracker.MAX_RECENT_ERRORS)
  assert.equal(snapshot.recentErrors[0].requestId, `req-${tracker.MAX_RECENT_ERRORS + 10}`)
})

test('restore the real prisma queryRaw for other suites', () => {
  Reflect.set(prisma, '$queryRaw', originalQueryRaw)
})


test('an unavailable storage summary is distinct from zero connected accounts', async () => {
  reset()
  failStorage = true
  const { body } = await runRouter('GET', '/system/health', { headers: authHeaders('admin') })
  assert.equal(body.status, 'degraded')
  assert.equal(body.storageUnavailable, true)
  assert.ok(!JSON.stringify(body).includes('internal detail'))
})
