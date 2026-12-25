import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const sourcePath = fileURLToPath(new URL('../src/components/drive/MediaViewer.tsx', import.meta.url))
let vite
let MediaViewer
let directionalPrefetchIndices

before(async () => {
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
  MediaViewer = module.MediaViewer
  directionalPrefetchIndices = module.directionalPrefetchIndices
})
after(() => vite?.close())

test('directional prefetch only warms nearby items ahead in the navigation direction', () => {
  assert.deepEqual(directionalPrefetchIndices(2, 5, 1), [3, 4])
  assert.deepEqual(directionalPrefetchIndices(2, 5, -1), [1, 0])
  assert.deepEqual(directionalPrefetchIndices(0, 5, -1), [])
  assert.deepEqual(directionalPrefetchIndices(4, 5, 1), [])
  assert.deepEqual(directionalPrefetchIndices(3, 5, 1, 4), [4])
  assert.deepEqual(directionalPrefetchIndices(0, 5, 1, 1), [1])
  assert.deepEqual(directionalPrefetchIndices(1, 3, 1, 0), [2])
  for (const [index, count, direction] of [[-1, 5, 1], [5, 5, -1], [0, 0, 1], [1.5, 5, 1], [1, 5, 2]]) {
    assert.deepEqual(directionalPrefetchIndices(index, count, direction), [])
  }
})

test('viewer first paint keeps the stage placeholder and filmstrip thumbnail boxes stable', (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { fullscreenEnabled: false } })
  t.after(() => {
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
  assert.match(html, /class="media-stage" data-ready="false"/)
  assert.match(html, /class="media-placeholder"/)
  assert.equal(html.match(/class="private-thumbnail"/g)?.length, files.length)
  assert.equal(html.match(/skeleton-thumbnail/g)?.length, files.length)
})

test('viewer consumes cache leases for reduced thumbnails, prefetches directionally and releases on replacement', async () => {
  const source = await readFile(sourcePath, 'utf8')
  assert.match(source, /from '@\/lib\/thumbnail-cache'/)
  assert.match(source, /from '@\/lib\/thumbnail-policy'/)
  assert.match(source, /acquireThumbnail\(thumbnail, 'visible'\)/)
  assert.match(source, /acquireThumbnail\(path, 'prefetch'\)/)
  assert.match(source, /current\.release\(\)/)
  assert.match(source, /current\.invalidated\.then\(/)
  assert.match(source, /lease\.invalidated\.then\(/)
  assert.match(source, /current\.url !== url/)
  assert.match(source, /removeAttribute\('src'\)/)
  assert.match(source, /for \(const lease of leases\) lease\.release\(\)/)
  assert.match(source, /if \(current\.url\)/)
  assert.match(source, /thumbnailPath\(\{ id: file\.id, thumbnailVersion: presentation\.thumbnailVersion/)
  assert.match(source, /mediaKey = `\$\{file\.id\}:\$\{file\.thumbnailVersion\}`/)
  assert.match(source, /key=\{mediaKey\}/)
  assert.match(source, /directionalPrefetchIndices\(index, count, direction\)/)
  assert.doesNotMatch(source, /requestThumbnail|URL\.createObjectURL|URL\.revokeObjectURL/)
})
