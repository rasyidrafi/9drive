import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  createSystemHealthLoader,
  errorRateLabel,
  formatHealthCount,
  formatUptime,
  normalizeSystemHealth,
  sanitizeHealthRoute,
  SYSTEM_HEALTH_ERROR,
  SYSTEM_HEALTH_INVALID_ERROR,
} from '../src/modules/settings/system-health.ts'

const healthy = {
  status: 'ok',
  uptimeSeconds: 3661,
  requests: 120,
  errors: 3,
  storage: { connected: 2, unhealthy: 0, stale: 1 },
  database: 'ok',
  recentErrors: [
    { at: '2026-01-02T03:04:05.000Z', method: 'get', route: '/files/550e8400-e29b-41d4-a716-446655440000/preview?token=secret', status: 500, requestId: 'req_1234-ABCD' },
    { at: 'invalid-date', method: 'TELEPORT', route: 'https://user:pass@example.test/files', status: 503, requestId: 'x' },
  ],
  message: 'backend detail that must never be shown',
  stack: 'secret stack',
  token: 'secret-token',
}

test('health payload is narrowed to the documented fields only', () => {
  const data = normalizeSystemHealth(healthy)
  assert.deepEqual(data, {
    status: 'ok',
    uptimeSeconds: 3661,
    requests: 120,
    errors: 3,
    storage: { connected: 2, unhealthy: 0, stale: 1 },
    database: 'ok',
    recentErrors: [
      { at: '2026-01-02T03:04:05.000Z', method: 'GET', route: '/files/:id/preview', status: 500, requestId: 'req_1234-ABCD' },
      { at: '', method: '—', route: '—', status: 503, requestId: '—' },
    ],
  })
  assert.equal('message' in data, false)
  assert.equal('stack' in data, false)
  assert.equal('token' in data, false)
})

test('malformed health payloads are rejected as a whole', () => {
  for (const value of [
    null, [], 'ok',
    { ...healthy, status: 'fine' },
    { ...healthy, database: 'down' },
    { ...healthy, uptimeSeconds: -1 },
    { ...healthy, requests: 'lots' },
    { ...healthy, storage: null },
    { ...healthy, storage: { connected: 1, unhealthy: 0 } },
    { ...healthy, recentErrors: 'none' },
  ]) assert.equal(normalizeSystemHealth(value), null)
})

test('routes drop queries and hide concrete identifiers', () => {
  assert.equal(sanitizeHealthRoute('/folders/123456'), '/folders/:id')
  assert.equal(sanitizeHealthRoute('/files/abcdef0123456789'), '/files/:id')
  assert.equal(sanitizeHealthRoute('/users/jane@example.test'), '/users/:id')
  assert.equal(sanitizeHealthRoute('/files/550e8400-e29b-41d4-a716-446655440000?x=1#y'), '/files/:id')
  assert.equal(sanitizeHealthRoute('/gallery'), '/gallery')
  assert.equal(sanitizeHealthRoute('not-a-route'), '—')
  assert.equal(sanitizeHealthRoute('/files%2F123456'), '/:id')
})

test('numeric and uptime formatting stay compact and safe', () => {
  assert.equal(formatHealthCount(1234567), '1,234,567')
  assert.equal(formatHealthCount(-1), 'Unknown')
  assert.equal(formatHealthCount('7'), 'Unknown')
  assert.equal(formatUptime(0), '0s')
  assert.equal(formatUptime(59), '59s')
  assert.equal(formatUptime(3661), '1h 1m')
  assert.equal(formatUptime(90061), '1d 1h')
  assert.equal(formatUptime('3661'), 'Unknown')
  assert.equal(errorRateLabel(120, 3), '2.5%')
  assert.equal(errorRateLabel(0, 0), null)
})

test('health is manual-only: subscribing reads nothing until refresh', async () => {
  let calls = 0
  const loader = createSystemHealthLoader(async () => { calls++; return healthy })
  const unsubscribe = loader.subscribe(() => {})
  assert.equal(loader.getSnapshot().phase, 'idle')
  assert.equal(calls, 0)
  await loader.refresh()
  assert.equal(calls, 1)
  assert.equal(loader.getSnapshot().phase, 'success')
  assert.equal(loader.getSnapshot().data.status, 'ok')
  unsubscribe()
})

test('a slow earlier read cannot replace a newer manual reload', async () => {
  const slow = Promise.withResolvers()
  let calls = 0
  const loader = createSystemHealthLoader(() => (++calls === 1 ? slow.promise : Promise.resolve({ ...healthy, status: 'degraded', errors: 9 })))
  const first = loader.refresh()
  await loader.refresh()
  assert.equal(loader.getSnapshot().data.status, 'degraded')
  slow.resolve(healthy)
  await first
  assert.equal(loader.getSnapshot().data.status, 'degraded')
  assert.equal(loader.getSnapshot().data.errors, 9)
})

test('failed and malformed reloads keep the last good snapshot with fixed copy', async () => {
  let mode = 'ok'
  const loader = createSystemHealthLoader(async () => {
    if (mode === 'fail') throw new Error('raw backend detail with token=secret')
    if (mode === 'bad') return { nope: true }
    return healthy
  })
  await loader.refresh()
  const good = loader.getSnapshot().data
  mode = 'fail'
  await loader.refresh()
  assert.equal(loader.getSnapshot().phase, 'error')
  assert.equal(loader.getSnapshot().data, good)
  assert.equal(loader.getSnapshot().error, SYSTEM_HEALTH_ERROR)
  assert.equal(loader.getSnapshot().error.includes('secret'), false)
  mode = 'bad'
  await loader.refresh()
  assert.equal(loader.getSnapshot().phase, 'error')
  assert.equal(loader.getSnapshot().data, good)
  assert.equal(loader.getSnapshot().error, SYSTEM_HEALTH_INVALID_ERROR)
})

test('cancelling clears loading without fabricating a checked snapshot', async () => {
  const pending = Promise.withResolvers()
  let signal
  const loader = createSystemHealthLoader((current) => { signal = current; return pending.promise })
  const run = loader.refresh()
  assert.equal(loader.getSnapshot().phase, 'loading')
  loader.cancel()
  assert.equal(signal.aborted, true)
  assert.equal(loader.getSnapshot().phase, 'idle')
  assert.equal(loader.getSnapshot().data, null)
  pending.resolve(healthy)
  await run
  assert.equal(loader.getSnapshot().phase, 'idle')
})
