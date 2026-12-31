import assert from 'node:assert/strict'
import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

function control(container, tag, label) {
  const element = [...container.querySelectorAll(tag)].find(node => node.textContent.trim() === label)
  assert.ok(element, `Missing ${tag}: ${label}`)
  return element
}

async function mountGallery(files = [], initialPath = '/gallery') {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://9drive.test/' })
  const globals = {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    AbortController: dom.window.AbortController,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  }
  const originalGlobals = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  const originalNodeEnv = process.env.NODE_ENV
  let vite, act, root
  onTestFinished(async () => {
    try {
      if (root) await act(async () => root.unmount())
      await vite?.close()
    } finally {
      dom.window.close()
      for (const [key, descriptor] of Object.entries(originalGlobals)) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        else delete globalThis[key]
      }
      if (originalNodeEnv === undefined) delete process.env.NODE_ENV
      else process.env.NODE_ENV = originalNodeEnv
    }
  })
  Object.assign(globalThis, globals)
  dom.window.HTMLElement.prototype.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 900, 600)
  process.env.NODE_ENV = 'development'

  const album = { id: 'empty-album', name: 'Empty album', count: 0, coverFileId: null, coverThumbnailVersion: null }
  const galleryRequests = []
  const pageRequests = []
  const seeks = []
  let failGallery = false
  const unexpected = []
  spyOn(globalThis, 'fetch').mockImplementation(async (input, options = {}) => {
    const url = new URL(String(input), dom.window.location.href)
    const method = options.method ?? 'GET'
    if (method === 'GET' && url.pathname === '/library/albums') return Response.json({ albums: [album] })
    if (method === 'GET' && url.pathname === '/gallery') {
      galleryRequests.push(url.searchParams.get('albumId'))
      if (failGallery) return Response.json({ message: 'Unavailable' }, { status: 500 })
      const cursor = url.searchParams.get('cursor')
      if (cursor !== null) {
        const before = url.searchParams.has('before')
        seeks.push({ cursor, before })
        const anchor = files.findIndex(file => file.id === cursor)
        const from = before ? Math.max(0, anchor - 40) : anchor + 1
        const to = before ? anchor : Math.min(files.length, from + 40)
        return Response.json({ files: files.slice(from, to), nextCursor: to < files.length ? files[to - 1].id : null,
          previousCursor: from > 0 && from < to ? files[from].id : null })
      }
      const page = Math.min(Number(url.searchParams.get('page') ?? 1), Math.max(1, Math.ceil(files.length / 40)))
      pageRequests.push(page)
      const from = (page - 1) * 40
      const to = Math.min(page * 40, files.length)
      return Response.json({ files: files.slice(from, to), total: files.length, page, nextCursor: null,
        forwardCursor: to < files.length ? files[to - 1].id : null, previousCursor: from > 0 ? files[from].id : null })
    }
    unexpected.push(`${method} ${url.pathname}${url.search}`)
    throw new Error(`Unexpected request: ${unexpected.at(-1)}`)
  })

  const react = await import('react')
  const { createElement } = react
  act = react.act
  const { createRoot } = await import('react-dom/client')
  const { MemoryRouter, useLocation } = await import('react-router')
  function Location() { return createElement('div', { 'data-test-location': useLocation().search }) }
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: {
      '@': fileURLToPath(new URL('../src', import.meta.url)),
      '@file-image-tasks': fileURLToPath(new URL('../src/file-image-tasks.ts', import.meta.url)),
    } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  const { GalleryPage } = await vite.ssrLoadModule('/src/pages/GalleryPage.tsx')
  const { UploadProvider } = await vite.ssrLoadModule('/src/context/UploadContext.tsx')
  const container = document.getElementById('root')
  root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [initialPath] },
    createElement(UploadProvider, null, createElement(Location), createElement(GalleryPage)))))

  return { container, act, album, galleryRequests, pageRequests, seeks, unexpected, setGalleryFailure: (value) => { failGallery = value } }
}

test('gallery has no local search or empty header row and retains an accessible page heading', async () => {
  const { container } = await mountGallery()
  assert.ok(container.querySelector('input[placeholder="Search gallery"]') === null)
  assert.ok(container.querySelector('.gallery-search, .gallery .folio-hero') === null)
  const heading = container.querySelector('.gallery h1')
  assert.equal(heading?.textContent, 'Gallery')
  assert.ok(heading?.classList.contains('sr-only'))
  assert.ok(container.querySelector('.gallery-workspace'))
})

test('selected-item actions appear below the gallery tabs and above the content', async () => {
  const files = [{ id: 'one', name: 'one.jpg', mimeType: 'image/jpeg', createdAt: '2026-01-01T00:00:00Z' }]
  const { container, act } = await mountGallery(files)
  const content = container.querySelector('.gallery-content')
  assert.ok(content)
  assert.ok(content.querySelector('[aria-label="Actions for selected items"]') === null)
  const checkbox = content.querySelector('.gallery-select')
  assert.ok(checkbox)
  await act(async () => checkbox.click())
  const children = [...content.children]
  const toolbar = content.querySelector('.gallery-tools')
  const actions = content.querySelector('[aria-label="Actions for selected items"]')
  const timeline = content.querySelector('.gallery-timeline')
  assert.ok(toolbar && actions && timeline)
  assert.ok(children.indexOf(toolbar) < children.indexOf(actions))
  assert.ok(children.indexOf(actions) < children.indexOf(timeline))
  assert.match(actions.textContent, /1 selected/)
  for (const label of ['Favorite', 'Choose album', 'Add to album', 'Remove from album', 'Move to trash']) assert.match(actions.textContent, new RegExp(label))
  await act(async () => control(actions, 'button', 'Clear selection').click())
  assert.ok(content.querySelector('[aria-label="Actions for selected items"]') === null)
})

test('gallery modifier clicks and select-all include unmounted items on the current page', async () => {
  const files = Array.from({ length: 105 }, (_, index) => ({
    id: String(index), name: `${index}.jpg`, mimeType: 'image/jpeg', createdAt: '2026-01-01T00:00:00Z',
  }))
  const { container, act } = await mountGallery(files)
  const tiles = container.querySelectorAll('.gallery-open')
  assert.ok(tiles.length >= 4 && tiles.length < files.length)
  async function click(index, keys) {
    await act(async () => tiles[index].dispatchEvent(new window.MouseEvent('click', { bubbles: true, ...keys })))
  }
  await click(0, { ctrlKey: true })
  await click(3, { shiftKey: true })
  assert.equal(container.querySelectorAll('.gallery-select:checked').length, 4)
  await click(1, { metaKey: true })
  assert.equal(container.querySelectorAll('.gallery-select:checked').length, 3)
  await act(async () => document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', metaKey: true })))
  assert.match(container.textContent, /40 selected/)
})

test('gallery keeps numbered URLs and selection behavior while seeking to adjacent pages', async () => {
  const files = Array.from({ length: 105 }, (_, index) => ({
    id: String(index), name: `${index}.jpg`, mimeType: 'image/jpeg', createdAt: '2026-01-01T00:00:00Z',
  }))
  const { container, act, pageRequests, seeks } = await mountGallery(files)
  const pager = container.querySelector('nav[aria-label="Gallery pages"]')
  assert.ok(pager)
  assert.match(pager.textContent, /1–40 of 105 · Page 1 of 3/)
  const checkbox = container.querySelector('.gallery-select')
  assert.ok(checkbox)
  await act(async () => checkbox.click())
  assert.match(container.textContent, /1 selected/)
  await act(async () => control(pager, 'button', 'Next').click())
  assert.deepEqual(pageRequests, [1])
  assert.deepEqual(seeks, [{ cursor: '39', before: false }])
  assert.equal(new URLSearchParams(container.querySelector('[data-test-location]').dataset.testLocation).get('page'), '2')
  assert.match(pager.textContent, /41–80 of 105 · Page 2 of 3/)
  assert.doesNotMatch(container.textContent, /1 selected/)
  await act(async () => control(pager, 'button', 'Previous').click())
  assert.deepEqual(pageRequests, [1])
  assert.deepEqual(seeks.at(-1), { cursor: '40', before: true })
  assert.match(pager.textContent, /1–40 of 105 · Page 1 of 3/)
  await act(async () => control(pager, 'button', 'Next').click())
  const sort = container.querySelector('select[aria-label="Sort gallery"]')
  assert.ok(sort)
  await act(async () => { sort.value = 'Oldest first'; sort.dispatchEvent(new window.Event('change', { bubbles: true })) })
  assert.deepEqual(pageRequests, [1, 1])
  assert.match(pager.textContent, /1–40 of 105 · Page 1 of 3/)
})

test('gallery clamps an out-of-range URL page and replaces the address', async () => {
  const files = Array.from({ length: 85 }, (_, index) => ({
    id: String(index), name: `${index}.jpg`, mimeType: 'image/jpeg', createdAt: '2026-01-01T00:00:00Z',
  }))
  const { container, pageRequests } = await mountGallery(files, '/gallery?page=9')
  assert.match(container.querySelector('nav[aria-label="Gallery pages"]').textContent, /81–85 of 85 · Page 3 of 3/)
  assert.equal(new URLSearchParams(container.querySelector('[data-test-location]').dataset.testLocation).get('page'), '3')
  assert.deepEqual(pageRequests, [3])
})

test('gallery falls back to a numbered refresh when a seek reaches a changed boundary', async () => {
  const files = Array.from({ length: 85 }, (_, index) => ({
    id: String(index), name: `${index}.jpg`, mimeType: 'image/jpeg', createdAt: '2026-01-01T00:00:00Z',
  }))
  const { container, act, pageRequests, seeks } = await mountGallery(files, '/gallery?page=2')
  const pager = container.querySelector('nav[aria-label="Gallery pages"]')
  assert.ok(pager)
  files.splice(80)
  await act(async () => control(pager, 'button', 'Next').click())
  assert.deepEqual(seeks, [{ cursor: '79', before: false }])
  assert.deepEqual(pageRequests, [2, 2])
  assert.match(pager.textContent, /41–80 of 80 · Page 2 of 2/)
  assert.equal(new URLSearchParams(container.querySelector('[data-test-location]').dataset.testLocation).get('page'), '2')
})

test('a failed gallery refresh keeps the current page and offers retry', async () => {
  const files = [{ id: 'one', name: 'one.jpg', mimeType: 'image/jpeg', createdAt: '2026-01-01T00:00:00Z' }]
  const { container, act, setGalleryFailure } = await mountGallery(files)
  setGalleryFailure(true)
  await act(async () => window.dispatchEvent(new window.Event('9drive:upload-completed')))
  assert.match(container.textContent, /Could not refresh the gallery/)
  assert.match(container.textContent, /one.jpg/)
  setGalleryFailure(false)
  await act(async () => control(container, 'button', 'Retry').click())
  assert.doesNotMatch(container.textContent, /Could not refresh the gallery/)
  assert.match(container.textContent, /one.jpg/)
})

test('Show all albums clears the empty album filter and loads the whole gallery', async () => {
  const { container, act, album, galleryRequests, unexpected } = await mountGallery()
  const allAlbums = control(container, 'button', 'All albums')
  const albumButton = container.querySelector('button[title="Empty album (0)"]')
  assert.ok(albumButton, 'Missing empty album button')
  assert.deepEqual(galleryRequests, [null])

  await act(async () => albumButton.click())
  assert.equal(albumButton.getAttribute('aria-pressed'), 'true')
  assert.equal(allAlbums.getAttribute('aria-pressed'), 'false')
  control(container, 'h2', 'No matching items in this album')
  assert.deepEqual(galleryRequests, [null, album.id])

  await act(async () => control(container, 'button', 'Show all albums').click())
  assert.deepEqual(galleryRequests, [null, album.id, null], 'The next request must omit albumId')
  assert.equal(allAlbums.getAttribute('aria-pressed'), 'true')
  assert.equal(albumButton.getAttribute('aria-pressed'), 'false')
  control(container, 'h2', 'No photos or videos yet')
  assert.doesNotMatch(container.textContent, /No matching items in this album|Show all albums/)
  assert.deepEqual(unexpected, [])
})

afterEach(() => mock.restore())
