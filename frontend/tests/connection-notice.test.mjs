import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, act, createElement, createRoot, MemoryRouter, root, container
let ConnectionNoticeProvider, MediaProcessing, apiFetch, requestThumbnail
const originalFetch = globalThis.fetch

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><main></main>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  ;({ act, createElement } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter } = await import('react-router'))
  vite = await createServer({ configFile: false, envFile: false,
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify('/api') },
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@people-extension': fileURLToPath(new URL('../src/people-extension.ts', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ ConnectionNoticeProvider } = await vite.ssrLoadModule('/src/components/ui/connection-notice.tsx'))
  ;({ MediaProcessing } = await vite.ssrLoadModule('/src/modules/settings/media-settings.tsx'))
  ;({ apiFetch, requestThumbnail } = await vite.ssrLoadModule('/src/lib/api.ts'))
  container = document.querySelector('main')
})

afterEach(async () => {
  await act(async () => root?.unmount())
  delete window.navigator.onLine
  globalThis.fetch = originalFetch
})
afterAll(async () => { await vite.close(); dom.window.close() })

async function render(child) {
  root = createRoot(container)
  await act(async () => root.render(createElement(ConnectionNoticeProvider, null, child)))
}
const notice = () => container.querySelector('aside.connection-notice')
const retry = () => notice().querySelector('button')
const setOnline = online => act(async () => {
  Object.defineProperty(window.navigator, 'onLine', { value: online, configurable: true })
  window.dispatchEvent(new window.Event(online ? 'online' : 'offline'))
})

test('one overlay handles API gateway and transport failures; retry probes health without replaying a write', async () => {
  await render(null)
  globalThis.fetch = async () => Response.json({ code: 'FILE_UNAVAILABLE', message: 'This file is unavailable' }, { status: 503 })
  await act(async () => assert.rejects(apiFetch('/files/file/availability'), { code: 'FILE_UNAVAILABLE' }))
  assert.ok(notice() === null)

  globalThis.fetch = async () => new Response('Bad Gateway', { status: 502 })
  await act(async () => assert.rejects(requestThumbnail('/files/file/thumbnail', new AbortController().signal), { status: 502 }))
  assert.ok(notice() === null)

  globalThis.fetch = async () => { throw new DOMException('Aborted', 'AbortError') }
  await act(async () => assert.rejects(apiFetch('/files'), { name: 'AbortError' }))
  assert.ok(notice() === null)

  const pendingRead = Promise.withResolvers()
  globalThis.fetch = async () => pendingRead.promise
  const earlier = apiFetch('/files')
  globalThis.fetch = async () => new Response('Bad Gateway', { status: 502 })
  await act(async () => assert.rejects(apiFetch('/folders', { method: 'POST', body: '{}' }), { status: 502 }))
  assert.match(notice().textContent, /Can’t reach 9Drive/)
  await act(async () => { pendingRead.resolve(Response.json([])); await earlier })
  assert.ok(notice(), 'an earlier in-flight response is not evidence of recovery')

  const checks = []
  globalThis.fetch = async (url, options) => {
    checks.push({ url, method: options.method ?? 'GET', credentials: options.credentials, cache: options.cache })
    return checks.length === 1 ? new Response('<html>Not the API</html>') : Response.json({ status: 'ok' })
  }
  await act(async () => retry().click())
  assert.ok(notice())
  await act(async () => retry().click())
  assert.ok(notice() === null)
  assert.deepEqual(checks, Array.from({ length: 2 }, () => ({ url: '/api/health', method: 'GET', credentials: 'omit', cache: 'no-store' })))

  globalThis.fetch = async () => { throw new TypeError('Failed to fetch') }
  await act(async () => assert.rejects(apiFetch('/files'), /Failed to fetch/))
  assert.ok(notice())
  globalThis.fetch = async () => Response.json([])
  await act(async () => apiFetch('/files'))
  assert.ok(notice() === null)
})

test('a failed thumbnail refresh uses the shared overlay and retries the visible read on reconnect', async () => {
  const requests = []
  const pending = Promise.withResolvers()
  const data = { policy: { imageEnabled: true, videoEnabled: false }, outputBytes: 0 }
  globalThis.fetch = async url => {
    requests.push(url)
    assert.equal(url, '/api/system/media/overview')
    if (requests.length === 1) return Response.json(data)
    if (requests.length === 2) return new Response('Bad Gateway', { status: 502, statusText: 'Bad Gateway' })
    return pending.promise
  }
  await render(createElement(MemoryRouter, { initialEntries: ['/settings#processing-thumbnails'] }, createElement(MediaProcessing)))
  const processing = container.querySelector('#media-processing')
  const refresh = [...processing.querySelectorAll('button')].find(button => button.textContent === 'Refresh')
  assert.ok(notice() === null)
  await act(async () => refresh.click())
  assert.equal(container.querySelectorAll('.connection-notice').length, 1)
  assert.match(notice().textContent, /Couldn’t refresh thumbnails.*Showing the last known values/)
  assert.doesNotMatch(processing.textContent, /Bad Gateway|Showing the last known values/)
  assert.match(processing.textContent, /Automatic thumbnail generation/)
  assert.ok(processing.querySelector('fieldset').disabled)

  await setOnline(false)
  assert.match(notice().textContent, /You’re offline/)
  assert.ok(retry().disabled)
  assert.equal(requests.length, 2)
  await setOnline(true)
  assert.equal(requests.length, 3)
  assert.ok(retry().disabled)
  await act(async () => pending.resolve(Response.json(data)))
  assert.ok(notice() === null)
  assert.ok(!processing.querySelector('fieldset').disabled)
})
