import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

test('first paint reserves a thumbnail without showing file artwork for previewable media', async () => {
  const vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  onTestFinished(() => vite.close())
  const { FileCover } = await vite.ssrLoadModule('/src/components/drive/FileCover.tsx')
  const render = (file) => renderToStaticMarkup(createElement(FileCover, { file }))
  const photo = { id: 'photo', thumbnailVersion: 'revision', name: 'photo.jpg', mimeType: 'image/jpeg' }
  const initial = render(photo)
  assert.match(initial, /skeleton-thumbnail/)
  assert.doesNotMatch(initial, /<svg|JPG/)
  assert.match(render({ ...photo, id: undefined }), />JPG</)
  assert.match(render({ id: 'doc', name: 'doc.pdf', mimeType: 'application/pdf' }), />PDF</)
})
