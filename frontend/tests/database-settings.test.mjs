import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, act, createElement, createRoot, DatabaseSettings, container, root

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ DatabaseSettings } = await vite.ssrLoadModule('/src/modules/settings/administration-database.tsx'))
})

afterAll(async () => {
  await act(async () => root?.unmount())
  container?.remove()
  await vite?.close()
  dom?.window.close()
})

test('database settings describe out-of-band MySQL backups without binary transfer controls', async () => {
  const requests = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (...args) => { requests.push(args); throw new Error('Unexpected request') }
  try {
    container = document.body.appendChild(document.createElement('div'))
    root = createRoot(container)
    await act(async () => root.render(createElement(DatabaseSettings)))
    assert.match(container.textContent, /MySQL backups and restores are managed outside 9Drive/)
    assert.match(container.textContent, /metadata, not files stored in S3/)
    assert.ok(container.querySelector('input[type="file"]') === null)
    assert.ok(container.querySelector('button') === null)
    assert.deepEqual(requests, [])
  } finally {
    globalThis.fetch = originalFetch
  }
})
