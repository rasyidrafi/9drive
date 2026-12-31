import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MediaViewer, PublicFilePage, router, auth
let root, container, harness

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://drive.test/' })
  for (const key of ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLVideoElement']) globalThis[key] = dom.window[key]
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  dom.window.HTMLImageElement.prototype.decode = async () => {}
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({ drawImage() {}, clearRect() {} })
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  router = await import('react-router')
  const virtual = {
    '@/lib/thumbnail-cache': `export function acquireThumbnail(path, priority) { return window.__media.lease('thumbnail', path, priority) }
      export function hasReadyThumbnail() { return false }`,
    '@/lib/medium-cache': `export function acquireMedium(path, priority) { return window.__media.lease('medium', path, priority) }
      export function mediumPath(f) { return '/files/' + encodeURIComponent(f.id) + '/medium?v=' + encodeURIComponent(f.thumbnailVersion) }`,
    '@/lib/media-access': `export function requestPreviewAccess(id, { signal }) { return window.__media.access(id, signal) }`,
    '@/lib/save-download': `export function saveDownload(blob, name) { window.__media.saved = { blob, name } }`,
    '@/lib/media-manifest': `export function useMediaManifest() { return window.__media.manifest }
      export function useVideoManifest() { return { manifest: window.__media.manifest, retry() {} } }
      export function useInitialVideoSources(url, m) { return url ? { url, hls: m.hls, remux: m.remux } : undefined }`,
    '@/lib/use-drive-listing': `export function useDriveListing() { return { data: window.__media.publicFile, pending: false, reload() {} } }`,
    './SharedVideoPlayer': `import { createElement } from 'react'
      export async function loadVideoPlayer() { window.__media.playerLoads++ }
      export function SharedVideoPlayer(props) { window.__media.player = props; return createElement('div', { 'data-mock-player': true }) }`,
    '@/components/drive/SharedVideoPlayer': `import { createElement } from 'react'
      export function SharedVideoPlayer(props) { window.__media.player = props; return createElement('div', { 'data-mock-player': true }) }`,
  }
  vite = await createServer({ configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@file-image-tasks': fileURLToPath(new URL('../src/file-image-tasks.ts', import.meta.url)) } },
    plugins: [{ name: 'progressive-media-mocks', enforce: 'pre',
      resolveId(id) {
        if (id in virtual) return `\0test:${id}`
        for (const name of Object.keys(virtual).filter(key => key.startsWith('@/'))) {
          const absolute = fileURLToPath(new URL(`../src/${name.slice(2)}`, import.meta.url))
          if (id === absolute || id === `${absolute}.ts` || id === `${absolute}.tsx`) return `\0test:${name}`
        }
      },
      load(id) { if (id.startsWith('\0test:')) return virtual[id.slice(6)] },
    }],
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  ;({ MediaViewer } = await vite.ssrLoadModule('/src/components/drive/MediaViewer.tsx'))
  ;({ PublicFilePage } = await vite.ssrLoadModule('/src/pages/PublicFilePage.tsx'))
  auth = await vite.ssrLoadModule('/src/lib/auth.ts')
})

function setup() {
  harness = {
    leases: [], requests: [], availability: [], available: true, availabilityGate: undefined, manifest: { state: 'ready' }, player: undefined, playerLoads: 0, warm: {},
    lease(type, path, priority) {
      const result = Promise.withResolvers(), invalidation = Promise.withResolvers()
      const item = { type, path, priority, url: null, ready: result.promise, invalidated: invalidation.promise, released: false,
        release() { this.released = true }, promote() {},
        resolve(url) { this.url = url; result.resolve(url) }, reject(error) { result.reject(error) },
        invalidate() { this.url = null; invalidation.resolve() },
      }
      if (this.warm[`${type}:${path}`]) item.resolve(this.warm[`${type}:${path}`])
      this.leases.push(item)
      return item
    },
    access(id, signal) {
      const result = Promise.withResolvers()
      signal.addEventListener('abort', () => result.reject(new DOMException('Aborted', 'AbortError')), { once: true })
      this.requests.push({ id, signal, ...result })
      return result.promise
    },
  }
  spyOn(globalThis, 'fetch').mockImplementation(async (input, options = {}) => {
    const url = new URL(input)
    assert.equal(options.method ?? 'GET', 'GET')
    assert.match(url.pathname, /^\/files\/[^/]+\/availability$/)
    harness.availability.push(url.pathname)
    if (harness.availabilityGate) await harness.availabilityGate.promise
    return Response.json({ available: harness.available })
  })
  window.__media = harness
  localStorage.setItem('9drive.user', JSON.stringify({ id: 'owner' }))
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
}
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined; container?.remove(); container = undefined
  harness?.clock?.restore()
  localStorage.clear()
  globalThis.fetch.mockRestore()
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

const photo = id => ({ id, thumbnailVersion: 'v1', name: `${id}.jpg`, mimeType: 'image/jpeg' })
const video = id => ({ id, thumbnailVersion: 'v1', name: `${id}.mp4`, mimeType: 'video/mp4' })
function props(files, index = 0) {
  return { ownerDownload: false, index, count: files.length, fileAt: i => files[i], caption: 'Today', onStar: async () => true, select() {}, close() {} }
}
function lease(type, id, priority = 'visible') {
  return harness.leases.find(item => item.type === type && item.path.includes(`/files/${id}/`) && item.priority === priority)
}
async function load(img) {
  await act(async () => { img.dispatchEvent(new window.Event('load')); await Promise.resolve() })
}
async function click(label) {
  const button = [...container.querySelectorAll('button')].find(item => item.getAttribute('aria-label') === label || item.textContent === label)
  assert.ok(button, `missing button ${label}`)
  await act(async () => button.click())
}

test('private images paint thumbnail then medium, and request the original only on zoom', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, props([photo('a')]))))
  assert.ok(lease('thumbnail', 'a'))
  assert.ok(lease('medium', 'a'))
  assert.equal(harness.requests.length, 0)
  await act(async () => lease('thumbnail', 'a').resolve('blob:thumb-a'))
  await load(container.querySelector('img[src="blob:thumb-a"]'))
  assert.equal(container.querySelector('img[src="blob:thumb-a"]').dataset.visible, 'true')
  await act(async () => lease('medium', 'a').resolve('blob:medium-a'))
  await load(container.querySelector('img[src="blob:medium-a"]'))
  assert.equal(container.querySelector('img[src="blob:medium-a"]').dataset.visible, 'true')
  assert.equal(harness.requests.length, 0)
  assert.equal(container.querySelector('.media-info').textContent, 'Show original')
  await click('Zoom in')
  assert.equal(harness.requests.length, 1)
  await act(async () => harness.requests[0].resolve({ url: '/preview/original-a', version: 'source-v1' }))
  await load(container.querySelector('img[src="/preview/original-a"]'))
  assert.equal(container.querySelector('img[src="/preview/original-a"]').dataset.visible, 'true')
  assert.match(container.querySelector('img[src="/preview/original-a"]').style.transform, /scale\(1\.5\)/)
  assert.equal(container.querySelector('.media-info').textContent.trim(), '150%')
  await click('Zoom out')
  assert.ok(container.querySelector('.media-info') === null, 'no empty badge at 100% with original loaded')
  assert.equal(container.querySelector('img[src="/preview/original-a"]').dataset.visible, 'true')
})

test('a decoded warm thumbnail is visible immediately while the medium request is pending', async () => {
  setup()
  harness.warm['thumbnail:/files/a/thumbnail?v=v1'] = 'blob:warm'
  harness.availabilityGate = Promise.withResolvers()
  await act(async () => root.render(createElement(MediaViewer, props([photo('a')]))))
  assert.deepEqual(harness.availability, ['/files/a/availability'])
  assert.ok(lease('thumbnail', 'a'))
  assert.equal(lease('medium', 'a'), undefined)
  assert.equal(container.querySelector('img[src="blob:warm"]').dataset.visible, 'true')
  assert.ok(container.querySelector('fieldset').disabled)
  await act(async () => harness.availabilityGate.resolve())
  assert.equal(container.querySelector('img[src="blob:warm"]').dataset.visible, 'true')
  assert.equal(container.querySelector('.media-stage').dataset.ready, 'true')
  assert.equal(harness.requests.length, 0)
})

test('viewer blocks media for a missing file and loads it after a successful retry', async () => {
  setup()
  harness.available = false
  await act(async () => root.render(createElement(MediaViewer, props([photo('a')]))))
  assert.match(container.textContent, /File unavailable/)
  assert.ok(lease('thumbnail', 'a').released)
  assert.equal(lease('medium', 'a'), undefined)
  assert.ok(container.querySelector('.media-stage') === null)
  assert.equal(harness.requests.length, 0)
  harness.available = true
  await click('Try again')
  assert.deepEqual(harness.availability, ['/files/a/availability', '/files/a/availability'])
  assert.ok(lease('thumbnail', 'a'))
  assert.ok(lease('medium', 'a'))
  assert.equal(harness.requests.length, 0)
})

test('navigation cancels stale tokens and directional medium prefetch, without prefetching video', async () => {
  setup()
  const files = [video('a'), photo('b'), photo('c')]
  await act(async () => root.render(createElement(MediaViewer, props(files, 1))))
  const speculative = lease('medium', 'c', 'prefetch')
  assert.ok(speculative)
  assert.equal(lease('medium', 'a', 'prefetch'), undefined)
  await click('Zoom in')
  const oldRequest = harness.requests[0]
  await act(async () => root.render(createElement(MediaViewer, props(files, 0))))
  assert.equal(speculative.released, true)
  assert.equal(oldRequest.signal.aborted, true)
  assert.equal(lease('medium', 'a'), undefined)
  assert.equal(harness.requests.at(-1).id, 'a')
  assert.ok(container.querySelector('img[src="/preview/original-b"]') === null)
})

test('a failed medium falls back to the original and leaves a visible retry on failure', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, props([photo('a')]))))
  await act(async () => lease('thumbnail', 'a').resolve('blob:thumb-a'))
  await load(container.querySelector('img[src="blob:thumb-a"]'))
  await act(async () => lease('medium', 'a').reject(new Error('Medium unavailable')))
  assert.equal(harness.requests.length, 1)
  await act(async () => harness.requests[0].reject(new Error('Network failure')))
  assert.equal(container.querySelector('img[src="blob:thumb-a"]').dataset.visible, 'true')
  assert.match(container.textContent, /Unable to load original preview/)
  await click('Retry')
  assert.equal(harness.requests.length, 2)
})

test('a stale medium version invalidates the viewer instead of loading a replaced original', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, props([photo('a')]))))
  await act(async () => lease('medium', 'a').reject(Object.assign(new Error('Stale'), { status: 409 })))
  assert.equal(harness.requests.length, 0)
  assert.match(container.textContent, /no longer available/)
})

test('an old decode completing after navigation cannot paint the new item', async () => {
  setup()
  const gate = Promise.withResolvers()
  const originalDecode = dom.window.HTMLImageElement.prototype.decode
  dom.window.HTMLImageElement.prototype.decode = () => gate.promise
  try {
    const files = [photo('a'), photo('b')]
    await act(async () => root.render(createElement(MediaViewer, props(files))))
    await act(async () => lease('thumbnail', 'a').resolve('blob:old'))
    const old = container.querySelector('img[src="blob:old"]')
    await act(async () => { old.dispatchEvent(new window.Event('load')) })
    await act(async () => root.render(createElement(MediaViewer, props(files, 1))))
    await act(async () => gate.resolve())
    assert.equal(old.isConnected, false)
    assert.ok(container.querySelector('img[src="blob:old"]') === null)
    assert.equal(container.querySelector('.media-stage').dataset.ready, 'false')
  } finally { dom.window.HTMLImageElement.prototype.decode = originalDecode }
})

test('private video UI code warms before availability without mounting a player', async () => {
  setup()
  harness.availabilityGate = Promise.withResolvers()
  await act(async () => root.render(createElement(MediaViewer, props([video('v')]))))
  assert.equal(harness.playerLoads, 1)
  assert.deepEqual(harness.availability, ['/files/v/availability'])
  assert.equal(harness.requests.length, 1)
  assert.equal(harness.player, undefined)
  await act(async () => harness.requests[0].resolve({ url: '/preview/v', version: 'revision' }))
  assert.equal(harness.player, undefined)
  await act(async () => harness.availabilityGate.resolve())
  assert.equal(harness.player.src, '/preview/v')
})

test('private video receives a thumbnail poster, refresh and user/version scoped resume', async () => {
  setup()
  harness.manifest = { state: 'ready', hls: 'https://drive.test/hls.m3u8', storyboard: 'https://drive.test/frames.vtt' }
  await act(async () => root.render(createElement(MediaViewer, props([video('v')]))))
  await act(async () => lease('thumbnail', 'v').resolve('blob:poster'))
  await load(container.querySelector('img[src="blob:poster"]'))
  await act(async () => harness.requests[0].resolve({ url: '/preview/old', version: 'revision', driveUrl: 'https://drive.google.com/file/d/abc/preview' }))
  assert.equal(harness.player.src, '/preview/old')
  assert.equal(harness.player.poster, 'blob:poster')
  assert.equal(harness.player.accountId, 'owner')
  assert.equal(harness.player.resumeKey, 'v:revision')
  let refreshed
  await act(async () => { refreshed = harness.player.onRefresh(); await Promise.resolve() })
  await act(async () => harness.requests[1].resolve({ url: '/preview/new', version: 'revision' }))
  assert.equal(await refreshed, '/preview/new')
  let changed
  await act(async () => { changed = harness.player.onRefresh(); await Promise.resolve() })
  // Observe the rejection before resolving the controlled token request.
  const rejected = assert.rejects(changed, /replaced/)
  await act(async () => harness.requests[2].resolve({ url: '/preview/replaced', version: 'new-revision' }))
  await rejected
  await act(async () => auth.clearAuthSession())
  assert.ok(container.querySelector('[data-mock-player]') === null)
  assert.match(container.textContent, /no longer available/)
})

test('public images use manifest media before original and public videos have no private history or Drive access', async () => {
  setup()
  harness.publicFile = { name: 'share.jpg', mimeType: 'image/jpeg', sizeBytes: '123', createdAt: '2026-01-01' }
  harness.manifest = { state: 'ready', image: 'https://cdn.test/medium.webp', poster: 'https://cdn.test/poster.webp' }
  const page = () => createElement(router.MemoryRouter, { initialEntries: ['/public/files/share'] },
    createElement(router.Routes, null, createElement(router.Route, { path: '/public/files/:token', element: createElement(PublicFilePage) })))
  await act(async () => root.render(page()))
  const medium = container.querySelector('img[src="https://cdn.test/medium.webp"]')
  assert.ok(medium)
  await load(medium)
  assert.equal(medium.dataset.visible, 'true')
  assert.ok(container.querySelector('img[src$="/preview"]') === null)
  await click('Zoom in')
  assert.ok(container.querySelector('img[src$="/public/files/share/preview"]'))
  await act(async () => root.unmount())
  root = createRoot(container)
  harness.publicFile = { ...harness.publicFile, name: 'share.mp4', mimeType: 'video/mp4' }
  harness.manifest = { state: 'ready', hls: 'https://cdn.test/hls.m3u8', poster: 'https://cdn.test/poster.webp' }
  await act(async () => root.render(page()))
  assert.equal(harness.player.hls, 'https://cdn.test/hls.m3u8')
  assert.equal(harness.player.resumeKey, undefined)
  assert.equal(harness.player.accountId, undefined)
  assert.equal(harness.player.driveUrl, undefined)
  assert.equal(harness.player.onRefresh, undefined)
})


test('owner viewer download rejects a non-attachment capability path', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), ownerDownload: true })))
  let clicked = false
  const anchor = spyOn(dom.window.HTMLAnchorElement.prototype, 'click').mockImplementation(() => { clicked = true })
  onTestFinished(() => anchor.mockRestore())
  globalThis.fetch.mockImplementation(async () => Response.json({ path: '//external.test/file' }))
  await click('Download')
  assert.equal(clicked, false)
  assert.equal(harness.saved, undefined)
})

test('People viewer keeps its existing authenticated blob download', async () => {
  setup()
  await act(async () => auth.setAuthSession({ sessionId: 'session', accessToken: 'access', user: { id: 'owner' } }))
  await act(async () => root.render(createElement(MediaViewer, props([photo('a')]))))
  const requests = []
  globalThis.fetch.mockImplementation(async (url, options) => {
    requests.push({ url: String(url), options })
    return new Response('original bytes')
  })
  await click('Download')
  assert.equal(requests.length, 1)
  assert.match(requests[0].url, /\/files\/a\/download$/)
  assert.equal(requests[0].options.headers.get('Authorization'), 'Bearer access')
  assert.equal(await harness.saved.blob.text(), 'original bytes')
  assert.equal(harness.saved.name, 'a.jpg')
})
