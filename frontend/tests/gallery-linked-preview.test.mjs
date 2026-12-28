import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('linked photo loads metadata then performs one availability check', async () => {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/gallery?photo=photo1' })
  const oldFetch = globalThis.fetch
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const requests = []
  let metadataAttempts = 0
  globalThis.fetch = async (url) => {
    requests.push(String(url))
    if (String(url).endsWith('/files/photo1')) {
      if (++metadataAttempts === 1) return new Response('', { status: 503 })
      return Response.json({ file: { id: 'photo1', name: 'photo.jpg', mimeType: 'image/jpeg', createdAt: '2025-01-01', thumbnailVersion: '1' } })
    }
    if (String(url).endsWith('/files/photo1/availability')) return Response.json({ available: true })
    return new Response('', { status: 404 })
  }
  const vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@file-image-tasks': fileURLToPath(new URL('../src/file-image-tasks.ts', import.meta.url)) } }, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { LinkedGalleryPhoto } = await vite.ssrLoadModule('/src/modules/gallery/gallery-timeline-preview.tsx')
  const { MemoryRouter } = await import('react-router')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  try {
    await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/gallery?photo=photo1'] }, createElement(LinkedGalleryPhoto, { feed: { hasMore: false, loadMore() {}, reconcile() {} } }))))
    assert.match(document.querySelector('main').textContent, /Photo unavailable/)
    assert.ok([...document.querySelectorAll('button')].some(button => button.textContent === 'Close'))
    await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent === 'Try again').click())
    assert.equal(metadataAttempts, 2)
    assert.equal(requests.filter(url => url.endsWith('/files/photo1/availability')).length, 1)
    assert.ok(document.querySelector('.media-stage'))
  } finally {
    await act(async () => root.unmount())
    await vite.close()
    globalThis.fetch = oldFetch
    dom.window.close()
    for (const key of ['window', 'document', 'localStorage', 'HTMLElement', 'Element', 'IS_REACT_ACT_ENVIRONMENT']) delete globalThis[key]
  }
})
