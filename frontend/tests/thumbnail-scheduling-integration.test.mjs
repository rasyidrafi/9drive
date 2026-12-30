import assert from 'node:assert/strict'
import { afterEach, mock, spyOn, test } from 'bun:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Exercise the real API -> scheduler -> cache graph, not isolated stubs.
const entry = 'thumbnail-scheduling-integration-entry'
const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn',
  mode: 'ai',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}`
      ? `export { createThumbnailCache } from '@/lib/thumbnail-cache';
         export { scheduleThumbnail, getThumbnailSchedulerStats } from '@/lib/thumbnail-queue';
         export { setAuthSession } from '@/lib/auth';
         export { bindThumbnailSession } from '@/lib/thumbnail-policy';
         export { authorizedPeopleThumbnails } from '@/lib/people-thumbnail-authorize'`
      : null,
  }],
  build: {
    write: false, lib: { entry, formats: ['es'], fileName: entry },
    rollupOptions: { input: entry, output: { codeSplitting: false } },
  },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output

let now = 0
let nextTimer = 0
const timers = new Map()
const nativeSetTimeout = globalThis.setTimeout
const nativeClearTimeout = globalThis.clearTimeout
let modules
try {
  globalThis.setTimeout = (fn, delay) => {
    const id = ++nextTimer
    timers.set(id, { fn, at: now + delay })
    return id
  }
  globalThis.clearTimeout = (id) => timers.delete(id)
  modules = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
} finally {
  globalThis.setTimeout = nativeSetTimeout
  globalThis.clearTimeout = nativeClearTimeout
}

function advance(ms) {
  const target = now + ms
  for (;;) {
    const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
    if (!next || next[1].at > target) break
    timers.delete(next[0])
    now = next[1].at
    next[1].fn()
  }
  now = target
}

test('coalesced promoted leases retry a real 202 then reuse one authenticated decoded result', async () => {
  const { createThumbnailCache, scheduleThumbnail, getThumbnailSchedulerStats, setAuthSession } = modules
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  })
  setAuthSession({ accessToken: 'access', sessionId: 'refresh', user: { id: 'owner', name: 'Test', email: 'owner@example.test' } })
  // The cache validates a WebP header before using the mocked decoder.
  const bytes = new Uint8Array(30)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from('WEBPVP8X'), 8)
  view.setUint32(16, 10, true)
  bytes[24] = bytes[27] = 7 // 8 x 8
  let requests = 0
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    assert.match(String(url), /\/files\/file\/thumbnail\?v=revision$/)
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer access')
    return ++requests === 1
      ? new Response(null, { status: 202, headers: { 'Retry-After': '2' } })
      : new Response(bytes, { headers: { 'Content-Type': 'image/webp' } })
  })
  const revoked = []
  const cache = createThumbnailCache({
    schedule: scheduleThumbnail, reuse: true, canReuse: () => true,
    createUrl: () => 'blob:test-thumbnail', revokeUrl: url => revoked.push(url),
    createImage: () => ({ naturalWidth: 8, naturalHeight: 8, decode: async () => {}, removeAttribute() {} }),
  })
  const path = '/files/file/thumbnail?v=revision'
  const prefetch = cache.acquire(path, 'prefetch')
  const visible = cache.acquire(path, 'visible')
  await nextTurn()
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(getThumbnailSchedulerStats().retriesScheduled, 1)
  // The configured scheduler's jitter is at most 25% of 2 seconds.
  advance(2500)
  assert.deepEqual(await Promise.all([prefetch.ready, visible.ready]), ['blob:test-thumbnail', 'blob:test-thumbnail'])
  assert.equal(fetch.mock.calls.length, 2)
  prefetch.release()
  visible.release()
  const warm = cache.acquire(path, 'visible')
  assert.equal(warm.url, 'blob:test-thumbnail')
  assert.equal(await warm.ready, 'blob:test-thumbnail')
  assert.equal(fetch.mock.calls.length, 2)
  warm.release()
  cache.clear()
  assert.deepEqual(revoked, ['blob:test-thumbnail'])
})

test('People resolves authorization before scheduling a private foreground request', async () => {
  const { createThumbnailCache, scheduleThumbnail, getThumbnailSchedulerStats, setAuthSession, bindThumbnailSession, authorizedPeopleThumbnails } = modules
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: key => storage.delete(key),
    },
  })
  const token = `x.${Buffer.from(JSON.stringify({ sub: 'owner', sid: 'refresh', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url')}.x`
  setAuthSession({ accessToken: token, sessionId: 'refresh', user: { id: 'owner', name: 'Test', email: 'owner@example.test', role: 'admin' } })
  bindThumbnailSession()
  const id = 'a'.repeat(64)
  const path = `/system/ai/people/faces/${id}/thumbnail`
  const bytes = new Uint8Array(30)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from('WEBPVP8X'), 8)
  view.setUint32(16, 10, true)
  bytes[24] = bytes[27] = 7
  const requests = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const requestUrl = new URL(url, 'https://example.test')
    const pathname = requestUrl.pathname + requestUrl.search
    requests.push(pathname)
    assert.equal(new Headers(options.headers).get('Authorization'), `Bearer ${token}`)
    if (pathname.endsWith('/system/ai/people/faces/thumbnails')) {
      assert.equal(options.method, 'POST')
      assert.deepEqual(JSON.parse(options.body), { items: [{ id, ignored: false }] })
      return Response.json({ items: [{ id, ignored: false, state: 'resolve' }] })
    }
    assert.ok(pathname.endsWith(path))
    return new Response(bytes, { headers: { 'Content-Type': 'image/webp' } })
  })
  const cache = createThumbnailCache({
    schedule: scheduleThumbnail, endpoint: 'face', reuse: false, canReuse: () => false,
    createUrl: () => 'blob:people-cold', revokeUrl: () => {},
    createImage: () => ({ naturalWidth: 8, naturalHeight: 8, decode: async () => {}, removeAttribute() {} }),
  })
  const retriesBefore = getThumbnailSchedulerStats().retriesScheduled
  const authorized = authorizedPeopleThumbnails(cache)
  const lease = authorized.acquire(path, 'visible')
  assert.equal(await lease.ready, 'blob:people-cold')
  assert.equal(requests.length, 2)
  assert.ok(requests[0].endsWith('/system/ai/people/faces/thumbnails'))
  assert.ok(requests[1].endsWith(path))
  assert.equal(getThumbnailSchedulerStats().retriesScheduled, retriesBefore)
  lease.release()
  authorized.clear()
})

afterEach(() => mock.restore())
