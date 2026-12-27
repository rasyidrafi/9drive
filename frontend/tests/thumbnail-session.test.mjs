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
      resolveId(id, importer) { if (id === './thumbnail-queue' && importer?.endsWith('thumbnail-cache.ts')) return '\0queue' },
      load(id) { if (id === '\0queue') return `export function scheduleThumbnail() {
        return { ready: new Promise(() => {}), cancel() {}, promote() {} }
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
  globalThis.fetch = async () => new Promise(() => {})
  onTestFinished(() => { globalThis.fetch = originalFetch })
  stop = watchThumbnailSession()
  auth.setAuthSession({ accessToken: token('owner'), sessionId: 'refresh', user: { id: 'owner' } })
  const pending = id => acquireThumbnail(`/files/${id}/thumbnail?v=version`, 'visible').ready
  const a = pending('secret'), b = pending('other')
  const medium = acquireMedium('/files/secret/medium?v=version', 'visible').ready
  discardThumbnails(['secret'])
  await assert.rejects(a, { name: 'AbortError' })
  await assert.rejects(medium, { name: 'AbortError' })
  assert.equal(getThumbnailCacheStats().activeReferences, 1)
  assert.deepEqual(messages, ['library-changed'])
  channel.onmessage({ data: 'library-changed' })
  await assert.rejects(b, { name: 'AbortError' })
  assert.equal(invalidations, 1)
  const c = pending('secret')
  auth.clearAuthSession()
  await assert.rejects(c, { name: 'AbortError' })
  for (const key of ['9drive.user', '9drive.sessionId']) {
    browser.dispatchEvent(Object.assign(new Event('storage'), { storageArea: localStorage, key }))
  }
  assert.equal(reloads, 1)
  browser.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  assert.equal(reloads, 2)
  assert.equal(getThumbnailCacheStats().activeReferences, 0)
  assert.equal(getMediumCacheStats().activeReferences, 0)
})
