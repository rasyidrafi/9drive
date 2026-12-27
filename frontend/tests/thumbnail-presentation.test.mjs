import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const src = (rel) => readFileSync(fileURLToPath(new URL(`../src/${rel}`, import.meta.url)), 'utf8')
let vite
let presentation

beforeAll(async () => {
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  presentation = await vite.ssrLoadModule('/src/lib/thumbnail-presentation.ts')
})
afterAll(() => vite?.close())

const baseline = { x: .5, y: .5, thumbnailVersion: 'v1' }
const probe = (file) => {
  const { useThumbnailPresentation } = presentation
  let seen
  function Probe() { seen = useThumbnailPresentation(file); return null }
  renderToStaticMarkup(createElement(Probe))
  return seen
}

test('DTO positions normalize to the center when missing and clamp when out of range', () => {
  const { normalizeThumbnailCoordinate, thumbnailObjectPosition } = presentation
  assert.equal(normalizeThumbnailCoordinate(undefined), 0.5)
  assert.equal(normalizeThumbnailCoordinate(null), 0.5)
  assert.equal(normalizeThumbnailCoordinate(Number.NaN), 0.5)
  assert.equal(normalizeThumbnailCoordinate(-2), 0)
  assert.equal(normalizeThumbnailCoordinate(3), 1)
  assert.equal(normalizeThumbnailCoordinate(0.25), 0.25)
  assert.equal(thumbnailObjectPosition({ x: 0, y: 1 }), '0% 100%')
  assert.equal(thumbnailObjectPosition({ x: 0.5, y: 0.5 }), '50% 50%')
  assert.equal(probe({ id: 'plain', thumbnailVersion: 'v1' }).x, 0.5)
  assert.deepEqual(probe({ id: 'plain', thumbnailVersion: 'v1', thumbnailPositionX: 0.25, thumbnailPositionY: 0.75 }),
    { x: 0.25, y: 0.75, thumbnailVersion: 'v1' })
})

test('a published edit repositions mounted covers immediately and survives remount', async () => {
  const { publishThumbnailPresentation } = presentation
  const stale = { id: 'photo', thumbnailVersion: 'v1', thumbnailPositionX: 0.5, thumbnailPositionY: 0.5 }
  assert.deepEqual(probe(stale), { x: 0.5, y: 0.5, thumbnailVersion: 'v1' })
  publishThumbnailPresentation('photo', { value: { x: 0.2, y: 0.8, thumbnailVersion: 'v2' }, previous: baseline })
  assert.deepEqual(probe(stale), { x: 0.2, y: 0.8, thumbnailVersion: 'v2' }, 'stale listing copy keeps the edit')
  // Remount (virtualization) reads the same published value.
  assert.deepEqual(probe(stale), { x: 0.2, y: 0.8, thumbnailVersion: 'v2' })
  // The refreshed listing converges on the published value.
  assert.deepEqual(probe({ ...stale, thumbnailVersion: 'v2', thumbnailPositionX: 0.2, thumbnailPositionY: 0.8 }),
    { x: 0.2, y: 0.8, thumbnailVersion: 'v2' })
})

test('fresher server state is never overridden by a published edit', async () => {
  const { publishThumbnailPresentation } = presentation
  publishThumbnailPresentation('movie', { value: { x: 0.1, y: 0.9, thumbnailVersion: 'v2' }, previous: baseline })
  const stale = { id: 'movie', thumbnailVersion: 'v1', thumbnailPositionX: 0.5, thumbnailPositionY: 0.5 }
  assert.equal(probe(stale).x, 0.1)
  // A refresh carrying a newer version/position wins and drops the entry.
  assert.deepEqual(probe({ ...stale, thumbnailVersion: 'v3', thumbnailPositionX: 0.6, thumbnailPositionY: 0.4 }),
    { x: 0.6, y: 0.4, thumbnailVersion: 'v3' })
  assert.equal(probe(stale).x, 0.1, 'another tile holding the old DTO still reflects the edit')
})

test('a position-only edit keeps the same version but later server positions win', async () => {
  const { publishThumbnailPresentation } = presentation
  publishThumbnailPresentation('clip', { value: { x: 0.3, y: 0.3, thumbnailVersion: 'v1' }, previous: baseline })
  const coords = { id: 'clip', thumbnailVersion: 'v1' }
  assert.deepEqual(probe({ ...coords, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5 }), { x: 0.3, y: 0.3, thumbnailVersion: 'v1' })
  assert.deepEqual(probe({ ...coords, thumbnailPositionX: 0.7, thumbnailPositionY: 0.2 }), { x: 0.7, y: 0.2, thumbnailVersion: 'v1' })
})

test('clearing presentations and session changes drop published edits', async () => {
  const { publishThumbnailPresentation, clearThumbnailPresentations } = presentation
  const store = new Map()
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key),
  } })
  onTestFinished(() => { if (original) Object.defineProperty(globalThis, 'localStorage', original); else delete globalThis.localStorage })
  const auth = await vite.ssrLoadModule('/src/lib/auth.ts')
  const dto = { id: 'session-file', thumbnailVersion: 'v1', thumbnailPositionX: 0.5, thumbnailPositionY: 0.5 }
  publishThumbnailPresentation('session-file', { value: { x: 0, y: 1, thumbnailVersion: 'v2' }, previous: baseline })
  assert.equal(probe(dto).y, 1)
  clearThumbnailPresentations(['session-file'])
  assert.deepEqual(probe(dto), { x: 0.5, y: 0.5, thumbnailVersion: 'v1' })
  publishThumbnailPresentation('session-file', { value: { x: 0, y: 1, thumbnailVersion: 'v2' }, previous: baseline })
  auth.clearAuthSession()
  assert.deepEqual(probe(dto), { x: 0.5, y: 0.5, thumbnailVersion: 'v1' }, 'session change clears the store')
})

test('FileCover paints the normalized position with object-position and follows publishes', async () => {
  const { publishThumbnailPresentation, clearThumbnailPresentations } = presentation
  const { FileCover } = await vite.ssrLoadModule('/src/components/drive/FileCover.tsx')
  const file = { id: 'cover-photo', thumbnailVersion: 'v1', thumbnailPositionX: 0.25, thumbnailPositionY: 0.75, name: 'cover.jpg', mimeType: 'image/jpeg' }
  assert.match(renderToStaticMarkup(createElement(FileCover, { file })), /object-position:\s*25% 75%/)
  publishThumbnailPresentation('cover-photo', { value: { x: 0, y: 1, thumbnailVersion: 'v2' }, previous: { ...baseline, x: .25, y: .75 } })
  const html = renderToStaticMarkup(createElement(FileCover, { file }))
  assert.match(html, /object-position:\s*0% 100%/)
  // Object URL is pending in SSR; the published version reaches the path via thumbnailPath.
  assert.doesNotMatch(html, /thumbnail\?v=v1/)
  assert.match(src('components/drive/FileCover.tsx'), /thumbnailVersion: presentation\.thumbnailVersion/)
  clearThumbnailPresentations(['cover-photo'])
  assert.match(renderToStaticMarkup(createElement(FileCover, { file })), /object-position:\s*25% 75%/)
})

test('AlbumCover resolves the cover file presentation and defaults older payloads to center', async () => {
  const { AlbumCover } = await vite.ssrLoadModule('/src/components/gallery/AlbumCover.tsx')
  const base = { id: 'album-1', name: 'Trip', count: 2, coverFileId: 'cover-photo', coverThumbnailVersion: 'v1' }
  assert.match(renderToStaticMarkup(createElement(AlbumCover, { album: base })), /object-position:\s*50% 50%/)
  const positioned = { ...base, coverThumbnailPositionX: 0.8, coverThumbnailPositionY: 0.1 }
  assert.match(renderToStaticMarkup(createElement(AlbumCover, { album: positioned })), /object-position:\s*80% 10%/)
  assert.match(renderToStaticMarkup(createElement(AlbumCover, { album: { ...base, coverFileId: null, coverThumbnailVersion: null, count: 0 } })), /album-cover/)
})

test('covers wire the hook through PrivateThumbnail without touching the viewer or editor', () => {
  const cover = src('components/drive/FileCover.tsx')
  assert.match(cover, /useThumbnailPresentation/)
  assert.match(cover, /thumbnailObjectPosition/)
  assert.match(cover, /objectPosition=\{thumbnailObjectPosition\(presentation\)\}/)
  const album = src('components/gallery/AlbumCover.tsx')
  assert.match(album, /useThumbnailPresentation/)
  assert.match(album, /coverThumbnailPositionX/)
  const thumb = src('components/ui/private-thumbnail.tsx')
  assert.match(thumb, /objectPosition\?: string/)
  assert.match(thumb, /style=\{objectPosition \? \(\{ objectPosition \} satisfies CSSProperties\) : undefined\}/)
  assert.doesNotMatch(src('components/drive/MediaViewer.tsx'), /objectPosition/)
})
