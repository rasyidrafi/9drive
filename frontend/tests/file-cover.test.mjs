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
  for (const status of [{ integrityError: 'UPLOAD_DIGEST_MISMATCH' }, { verificationPending: true }]) {
    assert.doesNotMatch(render({ ...photo, ...status }), /skeleton-thumbnail/)
  }
  const initial = render(photo)
  assert.match(initial, /skeleton-thumbnail/)
  for (const outcome of ['NORMAL', 'REPAIRED', 'PARTIAL']) {
    const presentation = { outcome, version: 'a'.repeat(64), mimeType: photo.mimeType }
    assert.match(render({ ...photo, presentation }), /skeleton-thumbnail/)
  }
  assert.doesNotMatch(render({ ...photo, presentation: { outcome: 'REPAIRED', version: '' } }), /skeleton-thumbnail/)
  assert.doesNotMatch(initial, /<svg|JPG/)
  const restricted = renderToStaticMarkup(createElement(FileCover, { file: photo, suppressThumbnail: true }))
  assert.doesNotMatch(restricted, /skeleton-thumbnail/)
  assert.match(restricted, />JPG</)
  assert.match(render({ ...photo, id: undefined }), />JPG</)
  assert.match(render({ id: 'doc', name: 'doc.pdf', mimeType: 'application/pdf' }), />PDF</)
})


test('shared thumbnail renders a single video indicator and independent metadata and star overlays', async () => {
  const vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  onTestFinished(() => vite.close())
  const { FileThumbnail } = await vite.ssrLoadModule('/src/components/drive/FileThumbnail.tsx')
  const file = { name: 'clip.mp4', mimeType: 'video/mp4' }
  const html = renderToStaticMarkup(createElement(FileThumbnail, { file, size: '12 MB', metadata: 'December 28, 2026 · MP4', starred: true }))
  assert.match(html, /data-video="true" data-starred="true"/)
  assert.equal((html.match(/file-thumbnail-video/g) ?? []).length, 1)
  assert.doesNotMatch(html, /file-cover-video-icon/)
  assert.match(html, /file-thumbnail-size[^>]*>12 MB/)
  assert.match(html, /file-thumbnail-metadata[^>]*>December 28, 2026 · MP4/)
  assert.match(html, /file-thumbnail-star[^>]*role="img" aria-label="Starred"/)
  const noMetadata = renderToStaticMarkup(createElement(FileThumbnail, { file, size: '12 MB' }))
  assert.doesNotMatch(noMetadata, /file-thumbnail-metadata|file-thumbnail-star/)
  const css = await Bun.file(new URL('../src/components/drive/file-thumbnail.css', import.meta.url)).text()
  assert.match(css, /\.file-thumbnail-video \{ left: 8px; bottom: 8px;/)
  assert.match(css, /\.file-thumbnail-star \{ right: 8px; bottom: 8px;/)
  assert.match(css, /\.file-thumbnail-metadata \{ left: 8px; bottom: 8px;/)
  assert.match(css, /\[data-video=true\]\[data-starred=true\] \.file-thumbnail-metadata/)
})
