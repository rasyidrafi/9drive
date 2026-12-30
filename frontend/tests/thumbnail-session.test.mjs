import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const token = (sub, exp = Date.now() / 1000 + 600) => `header.${Buffer.from(JSON.stringify({ sub, exp })).toString('base64url')}.signature`

test('resident thumbnail reuse is bound to owner, refresh session and unexpired access', async () => {
  const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  onTestFinished(() => vite.close())
  const store = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key),
  } })
  onTestFinished(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage })
  const auth = await vite.ssrLoadModule('/src/lib/auth.ts')
  const { bindThumbnailSession, canReuseSession, thumbnailPath } = await vite.ssrLoadModule('/src/lib/thumbnail-policy.ts')
  let resets = 0
  const stop = auth.onSessionChange(() => { resets++; bindThumbnailSession() })
  onTestFinished(stop)
  assert.equal(canReuseSession(), false)
  auth.setAuthSession({ accessToken: token('a'), sessionId: 'first', user: { id: 'a', role: 'admin' } })
  assert.equal(canReuseSession(), true)
  auth.updateStoredUser({ id: 'a', role: 'admin', name: 'new display name' })
  assert.equal(resets, 1)
  for (const invalid of [token('b'), token('a', 0), 'malformed']) {
    auth.setAccessToken(invalid)
    assert.equal(canReuseSession(), false)
  }
  auth.setAccessToken(token('a'))
  assert.equal(canReuseSession(), true)
  assert.equal(resets, 1, 'routine refresh does not evict')
  store.set('9drive.sessionId', 'other-tab')
  assert.equal(auth.getAccessToken(), null, 'the old access token is no longer available')
  assert.equal(canReuseSession(), false, 'even before the storage event')
  auth.setAuthSession({ accessToken: token('b'), sessionId: 'second', user: { id: 'b', role: 'admin' } })
  assert.equal(resets, 2)
  auth.updateStoredUser({ id: 'b', role: 'user' })
  assert.equal(resets, 3)
  auth.clearAuthSession()
  assert.equal(resets, 4)
  assert.equal(canReuseSession(), false)
  assert.equal(thumbnailPath({ id: 'a/b', thumbnailVersion: 'x&y' }), '/files/a%2Fb/thumbnail?v=x%26y')
})

test('session boundaries cancel active leases and propagate changes without identifiers', async () => {
  const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
    plugins: [{ name: 'controlled-network', enforce: 'pre',
      resolveId(id, importer) { if (id === './thumbnail-queue' && (importer?.endsWith('thumbnail-cache.ts') || importer?.endsWith('thumbnail-batch.ts'))) return '\0queue' },
      load(id) { if (id === '\0queue') return `export function scheduleThumbnail(options) {
        const job = { path: options.path, cancelled: false }
        globalThis.__thumbnailSessionJobs.push(job)
        return { ready: new Promise(() => {}), cancel() { job.cancelled = true }, promote() {} }
      }` },
    }],
  })
  onTestFinished(() => vite.close())
  const values = new Map(), messages = []
  const browser = new EventTarget()
  let reloads = 0, invalidations = 0, channel
  browser.location = { reload() { reloads++ } }
  browser.addEventListener('9drive:library-invalidated', () => invalidations++)
  let stop
  onTestFinished(() => stop?.())
  for (const [key, value] of Object.entries({
    localStorage: { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) },
    window: browser,
    BroadcastChannel: class { constructor() { channel = this } postMessage(data) { messages.push(data) } close() {} },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    onTestFinished(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key] })
  }
  const auth = await vite.ssrLoadModule('/src/lib/auth.ts')
  const { watchThumbnailSession, discardThumbnails } = await vite.ssrLoadModule('/src/lib/thumbnail-session.ts')
  const { acquireThumbnail, getThumbnailCacheStats } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const { acquireMedium, getMediumCacheStats } = await vite.ssrLoadModule('/src/lib/medium-cache.ts')
  const originalFetch = globalThis.fetch
  const jobs = [], requests = []
  const revision = 'a'.repeat(64)
  globalThis.__thumbnailSessionJobs = jobs
  globalThis.fetch = async (url, options = {}) => {
    requests.push({ url: String(url), method: options.method, body: options.body })
    if (String(url).endsWith('/files/batch/thumbnails')) {
      const { items } = JSON.parse(options.body)
      return Response.json({ items: items.map(({ id, version }) => ({ id, version, state: 'resolve' })) })
    }
    return await new Promise(() => {})
  }
  onTestFinished(() => { globalThis.fetch = originalFetch; delete globalThis.__thumbnailSessionJobs })
  const path = id => `/files/${id}/thumbnail?v=${revision}`
  const waitForJobs = async count => {
    for (let attempt = 0; attempt < 100 && jobs.length < count; attempt++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(jobs.length, count, 'authorization completed and started expected active leases')
  }
  const rejectPromptly = ready => assert.rejects(Promise.race([ready, new Promise(resolve => setTimeout(() => resolve('unexpected pending request'), 150))]))
  stop = watchThumbnailSession()
  await rejectPromptly(acquireThumbnail(path('secret'), 'visible').ready)
  assert.equal(requests.length, 0, 'an unbound session cannot make authorization or direct requests')
  assert.equal(jobs.length, 0, 'an unbound session cannot schedule a direct thumbnail read')
  auth.setAuthSession({ accessToken: token('owner'), sessionId: 'refresh', user: { id: 'owner' } })
  for (const invalid of ['/files/secret/thumbnail?v=version', `/files/secret/thumbnail?v=${revision}&extra=1`, '/files/secret/preview']) {
    await rejectPromptly(acquireThumbnail(invalid, 'visible').ready)
  }
  assert.equal(requests.length, 0, 'malformed paths never trigger network requests')
  assert.equal(jobs.length, 0, 'malformed paths cannot bypass authorization')
  const a = acquireThumbnail(path('secret'), 'visible')
  const b = acquireThumbnail(path('other'), 'visible')
  await waitForJobs(2)
  assert.equal(getThumbnailCacheStats().activeReferences, 2)
  assert.deepEqual(jobs.map(job => job.path).sort(), [path('other'), path('secret')])
  assert.ok(requests.length > 0, 'active leases require an authorization request')
  assert.ok(requests.every(request => request.url.endsWith('/files/batch/thumbnails') && request.method === 'POST'))
  const authorized = requests.flatMap(request => JSON.parse(request.body).items).map(({ id, version }) => ({ id, version }))
  assert.deepEqual(authorized.sort((a, b) => a.id.localeCompare(b.id)), [{ id: 'other', version: revision }, { id: 'secret', version: revision }])
  const medium = acquireMedium('/files/secret/medium?v=version', 'visible').ready
  const rejectedA = assert.rejects(a.ready, { name: 'AbortError' })
  const rejectedMedium = assert.rejects(medium, { name: 'AbortError' })
  discardThumbnails(['secret'])
  await rejectedA
  await rejectedMedium
  assert.equal(jobs.find(job => job.path === path('secret')).cancelled, true)
  assert.equal(jobs.find(job => job.path === path('other')).cancelled, false)
  assert.equal(getThumbnailCacheStats().activeReferences, 1)
  assert.deepEqual(messages, ['library-changed'])
  const rejectedB = assert.rejects(b.ready, { name: 'AbortError' })
  channel.onmessage({ data: 'library-changed' })
  await rejectedB
  assert.equal(invalidations, 1)
  const c = acquireThumbnail(path('secret'), 'visible')
  await waitForJobs(3)
  assert.equal(getThumbnailCacheStats().activeReferences, 1)
  const rejectedC = assert.rejects(c.ready, { name: 'AbortError' })
  auth.clearAuthSession()
  await rejectedC
  assert.equal(jobs[2].cancelled, true)
  for (const key of ['9drive.user', '9drive.sessionId']) {
    browser.dispatchEvent(Object.assign(new Event('storage'), { storageArea: localStorage, key }))
  }
  assert.equal(reloads, 1)
  browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  assert.equal(reloads, 2)
  assert.equal(getThumbnailCacheStats().activeReferences, 0)
  assert.equal(getMediumCacheStats().activeReferences, 0)
})


test('an expired Gallery listing grant is reauthorized after refreshing the session', async () => {
  const vite = await createServer({ configFile: false, envFile: false, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  onTestFinished(() => vite.close())
  const store = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key),
  } })
  onTestFinished(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage })
  const auth = await vite.ssrLoadModule('/src/lib/auth.ts')
  const { bindThumbnailSession } = await vite.ssrLoadModule('/src/lib/thumbnail-policy.ts')
  const { beginThumbnailListing, acceptThumbnailListing } = await vite.ssrLoadModule('/src/lib/thumbnail-listing-grants.ts')
  const { authorizedThumbnails } = await vite.ssrLoadModule('/src/lib/thumbnail-batch.ts')
  const expired = token('owner', 0), fresh = token('owner')
  auth.setAuthSession({ accessToken: expired, sessionId: 'session', user: { id: 'owner', role: 'user' } })
  bindThumbnailSession()
  const version = 'a'.repeat(64)
  const ticket = beginThumbnailListing('/gallery')
  acceptThumbnailListing(ticket, { files: [{ id: 'file' }], thumbnailGrants: [{ id: 'file', version, state: 'ready',
    revision: 'b'.repeat(64), digest: 'c'.repeat(64), bytes: 1, local: true }] })
  const calls = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const path = new URL(url).pathname
    calls.push({ path, authorization: new Headers(options.headers).get('Authorization') })
    if (path.endsWith('/auth/refresh')) return Response.json({ accessToken: fresh })
    if (calls.length === 1) return Response.json({ message: 'expired' }, { status: 401 })
    return Response.json({ items: [{ id: 'file', version, state: 'resolve' }] })
  }
  onTestFinished(() => { globalThis.fetch = previousFetch })
  const inner = () => ({ ready: Promise.resolve('blob:test'), invalidated: new Promise(() => {}), release() {}, promote() {} })
  const cache = authorizedThumbnails({ hasReady: () => false, acquireFrom: inner, invalidate() {}, clear() {} })
  const lease = cache.acquire(`/files/file/thumbnail?v=${version}`, 'visible')
  try {
    assert.equal(await lease.ready, 'blob:test')
    assert.deepEqual(calls.map(item => item.path), ['/files/batch/thumbnails', '/auth/refresh', '/files/batch/thumbnails'])
    assert.equal(calls[0].authorization, `Bearer ${expired}`)
    assert.equal(calls[2].authorization, `Bearer ${fresh}`)
  } finally { lease.release(); cache.clear() }
})
