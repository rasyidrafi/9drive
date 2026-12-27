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

async function mountGallery(files = []) {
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
  const unexpected = []
  spyOn(globalThis, 'fetch').mockImplementation(async (input, options = {}) => {
    const url = new URL(String(input), dom.window.location.href)
    const method = options.method ?? 'GET'
    if (method === 'GET' && url.pathname === '/library/albums') return Response.json({ albums: [album] })
    if (method === 'GET' && url.pathname === '/gallery') {
      galleryRequests.push(url.searchParams.get('albumId'))
      return Response.json({ files, nextCursor: null })
    }
    unexpected.push(`${method} ${url.pathname}${url.search}`)
    throw new Error(`Unexpected request: ${unexpected.at(-1)}`)
  })

  const react = await import('react')
  const { createElement } = react
  act = react.act
  const { createRoot } = await import('react-dom/client')
  const { MemoryRouter } = await import('react-router')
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
  await act(async () => root.render(createElement(MemoryRouter, null,
    createElement(UploadProvider, null, createElement(GalleryPage)))))

  return { container, act, album, galleryRequests, unexpected }
}

test('gallery modifier clicks and select-all include unmounted items up to the action limit', async () => {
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
  assert.match(container.textContent, /100 selected \(limit 100\)/)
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
