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

test('viewer first paint keeps the stage placeholder and filmstrip thumbnail boxes stable', () => {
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
  assert.match(html, /aria-label="Compress media"/)
  assert.match(html, /class="media-stage" data-ready="false"/)
  assert.match(html, /class="media-placeholder"/)
  assert.equal(html.match(/class="private-thumbnail"/g)?.length, files.length)
  assert.equal(html.match(/skeleton-thumbnail/g)?.length, files.length)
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
  assert.match(controllerSource, /mediaKey = `\$\{file\.id\}:\$\{file\.thumbnailVersion\}`/)
  assert.match(viewerSource, /key=\{mediaKey\}/)
  assert.match(prefetchSource, /directionalPrefetchIndices\(\{ index, count, direction \}\)/)
  assert.doesNotMatch(allSources.join('\n'), /requestThumbnail|URL\.createObjectURL|URL\.revokeObjectURL/)
})
