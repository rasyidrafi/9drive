import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { createServer } from 'vite'

test('private playback access uses an authenticated POST and the API-relative capability path', async () => {
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const originalFetch = globalThis.fetch
  const values = new Map()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key),
  } })
  const calls = []
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init })
    return Response.json({ path: '/files/preview/new-token', version: 'source-v1', directUrl: 'https://cdn.test/video' })
  }
  const vite = await createServer({ configFile: false, envFile: false,
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  onTestFinished(async () => {
    await vite.close(); globalThis.fetch = originalFetch
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage)
    else delete globalThis.localStorage
  })
  const { requestPreviewAccess } = await vite.ssrLoadModule('/src/lib/media-access.ts')
  const { setAuthSession } = await vite.ssrLoadModule('/src/lib/auth.ts')
  setAuthSession({ sessionId: 'session', accessToken: 'access', user: { id: 'owner' } })
  const signal = new AbortController().signal
  const value = await requestPreviewAccess('file/id', { signal })
  assert.match(calls[0].url, /\/files\/file%2Fid\/preview-token$/)
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].init.signal, signal)
  assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer access')
  assert.match(value.url, /\/files\/preview\/new-token$/)
  assert.equal(value.version, 'source-v1')
  assert.equal(value.directUrl, 'https://cdn.test/video')
  globalThis.fetch = async () => Response.json({ path: '/files/preview/raw', version: 'source-v1',
    directUrl: 'https://cdn.test/raw', driveUrl: 'https://provider.test/embed',
    recovery: { path: '/files/preview/private/recovery/key', version: 'key', outcome: 'PARTIAL', mimeType: 'video/mp4' } })
  const ordinary = await requestPreviewAccess('file/id', { signal })
  assert.match(ordinary.url, /\/files\/preview\/raw$/)
  assert.equal(ordinary.directUrl, 'https://cdn.test/raw')
  const recovered = await requestPreviewAccess('file/id', { signal, preferRecovery: true })
  assert.match(recovered.url, /\/files\/preview\/private\/recovery\/key$/)
  assert.equal(recovered.directUrl, undefined)
  assert.equal(recovered.driveUrl, undefined)
  assert.equal(recovered.recovery.outcome, 'PARTIAL')
  globalThis.fetch = async () => Response.json({ path: '/files/preview/raw', version: 'source-v1',
    recoveryState: { state: 'checking', stage: 'reading', bytes: '12', totalBytes: '30' } })
  const pending = await requestPreviewAccess('file/id', { signal, preferRecovery: true })
  assert.equal(pending.recoveryState.state, 'checking')
  assert.equal(pending.recoveryState.stage, 'reading')
  assert.equal(pending.recoveryState.bytes, '12')
  assert.equal(pending.recoveryState.totalBytes, '30')
  assert.match(pending.url, /\/files\/preview\/raw$/)
})
