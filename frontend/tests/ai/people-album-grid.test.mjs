import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let vite

beforeAll(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})

afterAll(async () => {
  await vite?.close()
})

test('people album keeps mixed dates in one ordered masonry grid', async () => {
  const { AlbumGrid } = await vite.ssrLoadModule('/src/modules/ai/people/album-grid.tsx')
  const groups = [
    { fileId: 'file-a', faces: [{ id: 'face-a', date: '2026-06-01T12:00:00Z' }] },
    { fileId: 'file-b', faces: [{ id: 'face-b', date: '2026-06-02T12:00:00Z' }] },
    { fileId: 'file-c', faces: [{ id: 'face-c', date: '2026-06-01T13:00:00Z' }] },
  ]
  const files = [
    { id: 'file-a', name: 'A.jpg', mimeType: 'image/jpeg', thumbnailVersion: '', createdAt: '2026-06-01T12:00:00Z' },
    { id: 'file-b', name: 'B.jpg', mimeType: 'image/jpeg', thumbnailVersion: '', createdAt: '2026-06-02T12:00:00Z' },
    { id: 'file-c', name: 'C.jpg', mimeType: 'image/jpeg', thumbnailVersion: '', createdAt: '2026-06-01T13:00:00Z' },
  ]
  const person = { id: 'person-a', clusterIds: [] }
  const data = {
    faces: { data: { files } },
    derived: { fileGroups: groups },
    viewer: { openPhoto() {} },
  }
  const markup = renderToStaticMarkup(createElement(AlbumGrid, { data, person, run: async () => false, busy: false }))
  const document = new JSDOM(markup).window.document

  assert.equal(document.querySelectorAll('.album-grid').length, 1)
  assert.equal(document.querySelectorAll('.album-days section, .album-days h2').length, 0)
  assert.deepEqual(
    [...document.querySelectorAll('.album-grid > .album-tile > [data-photo]')].map(tile => tile.getAttribute('data-photo')),
    ['file-a', 'file-b', 'file-c'],
  )
})

test('people album loading skeleton has no date heading or date sections', async () => {
  const { AlbumContentLoading } = await vite.ssrLoadModule('/src/modules/ai/people/loading.tsx')
  const markup = renderToStaticMarkup(createElement(AlbumContentLoading, { frames: false, total: 4 }))
  const document = new JSDOM(markup).window.document

  assert.equal(document.querySelectorAll('.skeleton .album-grid').length, 1)
  assert.equal(document.querySelectorAll('.skeleton .album-days .album-tile').length, 4)
  assert.equal(document.querySelectorAll('.skeleton h2, .skeleton section').length, 0)
})
