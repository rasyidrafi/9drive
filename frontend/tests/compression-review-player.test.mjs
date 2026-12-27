import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, ReviewPlayer

beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost' })
  globalThis.window = dom.window
  globalThis.document = window.document
  for (const name of ['Node', 'Element', 'HTMLElement', 'MutationObserver', 'HTMLMediaElement', 'HTMLVideoElement', 'HTMLCanvasElement', 'getComputedStyle', 'ShadowRoot', 'Document', 'HTMLButtonElement', 'HTMLInputElement', 'SVGElement', 'CustomEvent', 'Event', 'EventTarget', 'AbortController', 'AbortSignal']) globalThis[name] = window[name]
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.matchMedia = window.matchMedia
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({ configFile: false, envFile: false,
    resolve: { alias: [{ find: '@', replacement: fileURLToPath(new URL('../src', import.meta.url)) }] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ default: ReviewPlayer } = await vite.ssrLoadModule('/src/modules/settings/compression-review-player-media.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

test('each still preview reports its own load and errors independently', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const dimensions = []
  const errors = []
  const props = (title) => ({ url: `/${title}.png`, mimeType: 'image/png', title,
    onDimensions: ({ width, height }) => dimensions.push([title, width, height]), onError: () => errors.push(title) })
  try {
    await act(async () => root.render(createElement('div', null,
      createElement(ReviewPlayer, props('original')), createElement(ReviewPlayer, props('compressed')))))
    const images = container.querySelectorAll('img')
    Object.defineProperties(images[0], { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } })
    await act(async () => images[0].dispatchEvent(new Event('load')))
    assert.deepEqual(dimensions, [['original', 640, 480]])
    assert.equal(container.querySelectorAll('[role="status"]').length, 1)
    await act(async () => images[1].dispatchEvent(new Event('error')))
    assert.deepEqual(errors, ['compressed'])
    assert.equal(container.querySelectorAll('[role="status"]').length, 0)
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
