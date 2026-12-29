import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { JSDOM } from 'jsdom'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const sourceDir = new URL('../src/components/drive/', import.meta.url)
const readSource = (name) => readFile(fileURLToPath(new URL(name, sourceDir)), 'utf8')
let vite
let MediaViewer
let directionalPrefetchIndices

beforeAll(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('../src', import.meta.url)),
        '@file-image-tasks': fileURLToPath(new URL('../src/file-image-tasks.ts', import.meta.url)),
      },
    },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  const module = await vite.ssrLoadModule('/src/components/drive/MediaViewer.tsx')
  const prefetch = await vite.ssrLoadModule('/src/components/drive/media-viewer-prefetch.ts')
  MediaViewer = module.MediaViewer
  directionalPrefetchIndices = prefetch.directionalPrefetchIndices
})
afterAll(() => vite?.close())

test('directional prefetch only warms nearby items ahead in the navigation direction', () => {
  assert.deepEqual(directionalPrefetchIndices({ index: 2, count: 5, direction: 1 }), [3, 4])
  assert.deepEqual(directionalPrefetchIndices({ index: 2, count: 5, direction: -1 }), [1, 0])
  assert.deepEqual(directionalPrefetchIndices({ index: 0, count: 5, direction: -1 }), [])
  assert.deepEqual(directionalPrefetchIndices({ index: 4, count: 5, direction: 1 }), [])
  assert.deepEqual(directionalPrefetchIndices({ index: 3, count: 5, direction: 1, distance: 4 }), [4])
  assert.deepEqual(directionalPrefetchIndices({ index: 0, count: 5, direction: 1, distance: 1 }), [1])
  assert.deepEqual(directionalPrefetchIndices({ index: 1, count: 3, direction: 1, distance: 0 }), [2])
  for (const [index, count, direction] of [[-1, 5, 1], [5, 5, -1], [0, 0, 1], [1.5, 5, 1], [1, 5, 2]]) {
    assert.deepEqual(directionalPrefetchIndices({ index, count, direction }), [])
  }
})

test('rapid navigation follows the latest request and crosses a loading page with one press', async () => {
  const { useChoose, useViewerDirection } = await vite.ssrLoadModule('/src/components/drive/media-viewer-navigation.ts')
  const dom = new JSDOM('<main></main>')
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createRoot } = await import('react-dom/client')
  const container = document.querySelector('main')
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    dom.window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  })
  const selections = []
  let loads = 0, navigation
  function Viewer({ index, count }) {
    navigation = useChoose({ index, count, hasMore: true, loadMore: () => loads++,
      select: value => selections.push(value), resize() {} })
    return useViewerDirection(index, count)
  }
  const render = (index, count) => act(async () => root.render(createElement(Viewer, { index, count })))
  await render(0, 3)
  navigation.move(1)
  navigation.move(1)
  navigation.move(1)
  assert.deepEqual(selections, [1, 2])
  assert.equal(loads, 1)
  await render(2, 3)
  assert.equal(container.textContent, '1')
  await render(2, 5)
  assert.equal(container.textContent, '1', 'adding items keeps the last direction')
  assert.deepEqual(selections, [1, 2, 3])
  await render(4, 5)
  navigation.move(1)
  navigation.move(-1)
  await render(3, 6)
  assert.equal(container.textContent, '-1')
  assert.deepEqual(selections, [1, 2, 3, 3], 'back cancels the pending page advance')
})

test('viewer first paint checks availability without showing cached media or actions', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { fullscreenEnabled: false } })
  onTestFinished(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else delete globalThis.document
  })
  const files = [
    { id: 'a', thumbnailVersion: 'v1', name: 'a.jpg', mimeType: 'image/jpeg' },
    { id: 'b', thumbnailVersion: 'v2', name: 'b.jpg', mimeType: 'image/jpeg' },
  ]
  const html = renderToStaticMarkup(createElement(MediaViewer, {
    index: 0,
    count: files.length,
    fileAt: index => files[index],
    caption: 'Today',
    onStar: async () => true,
    select() {},
    close() {},
  }))
  assert.match(html, /Checking file/)
  assert.match(html, /aria-label="Close preview"/)
  assert.match(html, /aria-label="Next item"/)
  assert.match(html, /a.jpg/)
  assert.match(html, /Today/)
  assert.match(html, /<fieldset[^>]*disabled/)
  assert.match(html, /class="media-stage" role="status"/)
  assert.match(html, /media-strip-placeholder/)
  assert.doesNotMatch(html, /private-thumbnail|<img|resource-skeleton/)
})

test('pending People viewer keeps its cover action and omits file details', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { fullscreenEnabled: false } })
  onTestFinished(() => {
    if (original) Object.defineProperty(globalThis, 'document', original)
    else delete globalThis.document
  })
  const html = renderToStaticMarkup(createElement(MediaViewer, {
    index: 0, count: 1, fileAt: () => ({ id: 'a', name: 'a.jpg', mimeType: 'image/jpeg' }),
    caption: 'Today', select() {}, close() {}, hideInfo: true,
    toolbarAction: createElement('button', { type: 'button', 'aria-label': 'Set cover' }),
  }))
  assert.match(html, /<fieldset[^>]*disabled[\s\S]*aria-label="Set cover"[\s\S]*<\/fieldset>/)
  assert.doesNotMatch(html, /aria-label="File details"/)
  assert.match(html, /aria-label="Close preview"/)
})

test('delayed availability mounts and centers the rail while preserving focus and navigation', async () => {
  const dom = new JSDOM('<button id="outside">Outside</button><main></main>', { url: 'http://localhost/' })
  const originals = Object.fromEntries(['window', 'document', 'localStorage', 'HTMLElement', 'ResizeObserver', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const requests = new Map()
  const observers = []
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this) }
      observe(element) { this.element = element }
      disconnect() { this.disconnected = true }
    },
    fetch: input => String(input).includes('/availability')
      ? new Promise(resolve => requests.set(String(input).match(/\/files\/([^/]+)\/availability/)[1], resolve))
      : Promise.resolve(new Response('', { status: 404 })),
  })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  onTestFinished(async () => {
    await act(() => root.unmount())
    dom.window.close()
    for (const [key, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  })
  const files = ['a', 'b', 'c'].map(id => ({ id, thumbnailVersion: '1', name: `${id}.jpg`, mimeType: 'image/jpeg' }))
  let index = 0
  const props = { count: files.length, fileAt: i => files[i], caption: 'Today', onStar: async () => true, close() {}, select: i => { index = i; render() } }
  function render() { root.render(createElement(MediaViewer, { ...props, index })) }
  await act(render)
  const dialog = document.querySelector('dialog')
  const host = document.querySelector('.media-player-host')
  document.querySelector('[aria-label="Close preview"]').focus()
  await act(async () => { requests.get('a')(Response.json({ available: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
  const strip = document.querySelector('.media-strip')
  assert.ok(strip)
  const observer = observers.find(item => item.element === strip)
  assert.ok(observer)
  assert.ok(document.activeElement === document.querySelector('[aria-label="Close preview"]'))
  Object.defineProperties(strip, { clientWidth: { value: 100 }, scrollLeft: { value: 0, writable: true } })
  const active = strip.querySelector('[aria-current=true]')
  Object.defineProperties(active, { offsetLeft: { value: 90 }, offsetWidth: { value: 20 } })
  observer.callback()
  assert.equal(strip.scrollLeft, 50)
  await act(() => document.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  assert.equal(index, 1)
  assert.ok(observer.disconnected)
  assert.ok(document.querySelector('.media-player-host') === host)
  assert.ok(document.activeElement === document.querySelector('[aria-label="Close preview"]'))
  assert.ok(document.querySelector('.media-strip-placeholder'))
  await act(async () => { requests.get('b')(Response.json({ available: false })); await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.match(dialog.textContent, /File unavailable/)
  await act(() => document.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  assert.equal(index, 2)
  const outside = document.querySelector('#outside')
  outside.focus()
  await act(async () => { requests.get('c')(Response.json({ available: true })); await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.ok(document.activeElement === outside, 'availability does not steal focus from outside')
  document.querySelector('[aria-label="Close preview"]').focus()
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, value: host })
  await act(() => document.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
  assert.equal(index, 1)
  assert.ok(document.activeElement === host, 'fullscreen restores focus to the host')
  await act(() => document.activeElement.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })))
  assert.equal(index, 2)
})

test('viewer consumes cache leases for reduced thumbnails, prefetches directionally and releases on replacement', async () => {
  const viewerSource = await readSource('MediaViewer.tsx')
  const controllerSource = await readSource('media-viewer-controller.ts')
  const prefetchSource = await readSource('media-viewer-prefetch.ts')
  const stageSourcesSource = await readSource('media-viewer-stage-sources.ts')
  const stageStateSource = await readSource('media-viewer-stage-state.ts')
  const allSources = await Promise.all([
    'MediaViewer.tsx',
    'media-viewer-controller.ts',
    'media-viewer-prefetch.ts',
    'media-viewer-dialog-hooks.ts',
    'media-viewer-navigation.ts',
    'media-viewer-keyboard.ts',
    'media-viewer-actions.ts',
    'media-viewer-zoom.ts',
    'media-viewer-header.tsx',
    'media-viewer-chrome.tsx',
    'media-viewer-stage.tsx',
    'media-viewer-stage-image.tsx',
    'media-viewer-stage-runtime.ts',
    'media-viewer-stage-state.ts',
    'media-viewer-stage-sources.ts',
    'media-viewer-stage-access.ts',
    'media-viewer-stage-pan.ts',
    'media-viewer-stage-events.ts',
    'media-viewer-types.ts',
  ].map(readSource))
  assert.match(prefetchSource, /from '@\/lib\/thumbnail-cache'/)
  assert.match(prefetchSource, /from '@\/lib\/thumbnail-policy'/)
  assert.match(stageSourcesSource, /acquireThumbnail\(thumbnail, 'visible'\)/)
  assert.match(prefetchSource, /acquireThumbnail\(path, 'prefetch'\)/)
  assert.match(stageSourcesSource, /current\.release\(\)/)
  assert.match(stageSourcesSource, /current\.invalidated\.then\(/)
  assert.match(prefetchSource, /lease\.invalidated\.then\(/)
  assert.match(stageSourcesSource, /current\.url !== url/)
  assert.match(stageStateSource, /removeAttribute\('src'\)/)
  assert.match(prefetchSource, /for \(const lease of leases\) lease\.release\(\)/)
  assert.match(stageSourcesSource, /if \(current\.url\)/)
  assert.match(stageSourcesSource, /thumbnailPath\(\{ id: file\.id, thumbnailVersion: presentation\.thumbnailVersion/)
  assert.match(controllerSource, /mediaKey = `\$\{file\.id\}:\$\{file\.thumbnailVersion\}:\$\{presentation\?\.version \?\? ''\}`/)
  assert.match(viewerSource, /key=\{viewer\.mediaKey\}/)
  assert.match(prefetchSource, /directionalPrefetchIndices\(\{ index, count, direction \}\)/)
  assert.doesNotMatch(allSources.join('\n'), /requestThumbnail|URL\.createObjectURL|URL\.revokeObjectURL/)
})
