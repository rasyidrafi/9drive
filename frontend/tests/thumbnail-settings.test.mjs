import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, Panel, root, container, calls
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ MediaProcessing: Panel } = await vite.ssrLoadModule('/src/modules/settings/media-settings.tsx'))
})
afterEach(async () => { if (root) await act(async () => root.unmount()); root = undefined; container?.remove() })
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render({ legacy = false, fail = false } = {}) {
  calls = []
  const policy = { imageEnabled: true, videoEnabled: true, backfillActive: false }
  const breakdown = { faceThumbnailsEnabled: true, thumbnailBytes: { total: '6144', images: '1024', videos: '2048', faces: '3072' } }
  globalThis.fetch = async (input, options) => {
    if (options.method === 'PATCH') {
      const patch = JSON.parse(options.body)
      calls.push(patch)
      if (fail) return new Response('{}', { status: 500 })
      Object.assign(policy, patch)
      return new Response(null, { status: 204 })
    }
    if (options.method === 'POST') {
      calls.push(new URL(input, 'https://9drive.test').pathname)
      return new Response(null, { status: 204 })
    }
    return Response.json({ policy, outputBytes: 3072, ...(legacy ? {} : breakdown) })
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(createElement(Panel)))
}

test('switches save independently; read-only People contributes to cache and backfill', async () => {
  await render()
  const switches = container.querySelectorAll('[role="switch"]')
  assert.equal(switches.length, 2)
  assert.equal(container.querySelector('.thumbnail-status').textContent, 'Enabled')
  assert.match(container.textContent, /On when face indexing and People grouping are enabled\. Requires face analysis\./)
  assert.match(container.textContent, /videos, and detected faces/)
  assert.doesNotMatch(container.textContent, /Save changes|384 px/)
  assert.equal(container.querySelector('.processing-storage-summary strong').textContent, '6.00 KB')
  assert.deepEqual([...container.querySelectorAll('dd')].map(el => el.textContent), ['1.00 KB', '2.00 KB', '3.00 KB'])
  for (const control of switches) {
    assert.equal(control.getAttribute('aria-checked'), 'true')
    await act(async () => control.click())
    assert.equal(control.getAttribute('aria-checked'), 'false')
  }
  await act(async () => container.querySelector('.thumbnail-backfill button').click())
  assert.deepEqual(calls, [{ imageEnabled: false }, { videoEnabled: false }, '/system/media/backfill'])
})

test('an older response retains media totals, and a failed write restores the saved switch', async () => {
  await render({ legacy: true, fail: true })
  assert.equal(container.querySelector('.processing-storage-summary strong').textContent, '3.00 KB')
  assert.match(container.textContent, /for images and videos/)
  const toggle = container.querySelector('[role="switch"]')
  await act(async () => toggle.click())
  assert.equal(toggle.checked, true)
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  assert.match(container.textContent, /Could not save automatic generation/)
})
