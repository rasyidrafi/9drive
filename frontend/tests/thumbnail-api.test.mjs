import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const entry = 'thumbnail-api-test-entry'
const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}` ? `export { requestThumbnail, requestReadyPeopleThumbnail } from '@/lib/api'; export * from '@/lib/auth'` : null,
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { requestThumbnail, requestReadyPeopleThumbnail, setAuthSession } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

beforeEach(() => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  })
  setAuthSession({ accessToken: 'access', sessionId: 'refresh', user: { id: 'user', name: 'Test', email: 'test@example.test' } })
})

test('202 preserves Retry-After without treating a pending response as an image', async () => {
  const controller = new AbortController()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    assert.match(String(url), /\/files\/one\/thumbnail\?v=version$/)
    assert.equal(new Headers(options.headers).get('Authorization'), 'Bearer access')
    assert.equal(options.signal, controller.signal)
    return new Response(null, { status: 202, headers: { 'Retry-After': '7' } })
  })
  assert.deepEqual(await requestThumbnail('/files/one/thumbnail?v=version', controller.signal), { blob: null, retryAfter: '7' })
  assert.equal(fetch.mock.calls.length, 1)
})

test('ready-only People probes are limited to canonical covers and keep the caller abort signal', async () => {
  const controller = new AbortController()
  const id = 'a'.repeat(64)
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    assert.equal(new URL(url).pathname, `/system/ai/people/faces/${id}/thumbnail`)
    assert.equal(new URL(url).search, '?ready=1')
    assert.equal(options.signal, controller.signal)
    return new Response(null, { status: 202 })
  })
  assert.deepEqual(await requestReadyPeopleThumbnail(`/system/ai/people/faces/${id}/thumbnail`, controller.signal), { blob: null, retryAfter: null })
  assert.equal(fetch.mock.calls.length, 1)
  await assert.rejects(requestReadyPeopleThumbnail(`/system/ai/people/faces/${id}/thumbnail?frame=2`, controller.signal), /canonical People cover/)
  assert.equal(fetch.mock.calls.length, 1)
})

test('returns only image blobs and rejects successful non-image responses', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => new Response('webp bytes', { headers: { 'Content-Type': 'image/webp' } }))
  const controller = new AbortController()
  const result = await requestThumbnail('/files/id/thumbnail?v=v', controller.signal)
  assert.equal(result.retryAfter, null)
  assert.equal(result.blob.type, 'image/webp')
  assert.equal(await result.blob.text(), 'webp bytes')
  fetch.mockImplementation(() => Response.json({ message: 'not an image' }))
  await assert.rejects(requestThumbnail('/files/id/thumbnail?v=v', controller.signal), /Invalid thumbnail/)
})

test('HTTP retry metadata is available to the scheduler for 429 and 503', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => Response.json(
    { message: 'Slow down' }, { status: 429, headers: { 'Retry-After': '12' } },
  ))
  const controller = new AbortController()
  await assert.rejects(requestThumbnail('/files/id/thumbnail?v=v', controller.signal), { status: 429, retryAfter: '12' })
  fetch.mockImplementation(() => new Response('Unavailable', { status: 503, headers: { 'Retry-After': 'Wed, 21 Oct 2030 07:28:00 GMT' } }))
  await assert.rejects(requestThumbnail('/files/id/thumbnail?v=v', controller.signal), { status: 503, retryAfter: 'Wed, 21 Oct 2030 07:28:00 GMT' })
})

test('authenticated thumbnail requests refresh once and retain their abort signal', async () => {
  const controller = new AbortController()
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = new URL(url, 'https://example.test').pathname
    calls.push({ path, authorization: new Headers(options.headers).get('Authorization'), signal: options.signal })
    if (path.endsWith('/auth/refresh')) return Response.json({ accessToken: 'renewed' })
    return calls.filter(call => call.path === path).length === 1
      ? Response.json({ message: 'Expired' }, { status: 401 })
      : new Response('image', { headers: { 'Content-Type': 'image/webp' } })
  })
  const result = await requestThumbnail('/files/id/thumbnail?v=v', controller.signal)
  assert.equal(await result.blob.text(), 'image')
  assert.equal(calls.length, 3)
  assert.equal(calls[0].authorization, 'Bearer access')
  assert.match(calls[1].path, /\/auth\/refresh$/)
  assert.equal(calls[2].authorization, 'Bearer renewed')
  assert.equal(calls[0].signal, controller.signal)
  assert.equal(calls[2].signal, controller.signal)
})

test('abort reaches the authenticated fetch', async () => {
  const controller = new AbortController()
  spyOn(globalThis, 'fetch').mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  }))
  const result = requestThumbnail('/files/id/thumbnail?v=v', controller.signal)
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
})

afterEach(() => mock.restore())
