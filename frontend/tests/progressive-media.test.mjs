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
      export function useInitialVideoSources(url, m) { return url ? { url, hls: m.hls, remux: m.remux } : undefined }`,
    '@/lib/use-drive-listing': `export function useDriveListing() { return { data: window.__media.publicFile, pending: false, reload() {} } }`,
    './SharedVideoPlayer': `import { createElement } from 'react'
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
    leases: [], requests: [], availability: [], available: true, availabilityGate: undefined, manifest: { state: 'ready' }, player: undefined, warm: {},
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
  return { preferRecovery: false, index, count: files.length, fileAt: i => files[i], caption: 'Today', onStar: async () => true, select() {}, close() {} }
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


test('a repaired thumbnail can paint during the availability check without mounting the original or medium', async () => {
  setup()
  const recovery = { mimeType: 'image/jpeg', outcome: 'REPAIRED', version: 'b'.repeat(64) }
  const file = { ...photo('a'), thumbnailVersion: 'a'.repeat(64), presentation: recovery }
  const path = '/files/a/thumbnail?v=' + file.thumbnailVersion + '.' + recovery.version
  harness.warm['thumbnail:' + path] = 'blob:repaired'
  harness.availabilityGate = Promise.withResolvers()
  await act(async () => root.render(createElement(MediaViewer, { ...props([file]), preferRecovery: true })))
  assert.equal(harness.requests.length, 1)
  assert.equal(lease('thumbnail', 'a').path, path)
  assert.ok(container.querySelector('img[src="blob:repaired"]') === null)
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovery', version: 'source', recovery }))
  assert.equal(container.querySelector('img[src="blob:repaired"]').dataset.visible, 'true')
  assert.ok(container.querySelector('img[src="/preview/recovery"]') === null)
  await act(async () => harness.availabilityGate.resolve())
  assert.ok(container.querySelector('img[src="/preview/recovery"]'))
  assert.equal(lease('medium', 'a'), undefined)
  assert.equal(container.querySelector('img[src="blob:repaired"]').dataset.visible, 'true')
  await load(container.querySelector('img[src="/preview/recovery"]'))
  assert.equal(container.querySelector('img[src="blob:repaired"]').dataset.visible, 'false')
})

test('normal presentations retain the base thumbnail and the medium layer', async () => {
  setup()
  const recovery = { mimeType: 'image/jpeg', outcome: 'NORMAL', version: 'c'.repeat(64) }
  const file = { ...photo('a'), presentation: recovery }
  await act(async () => root.render(createElement(MediaViewer, { ...props([file]), preferRecovery: true })))
  assert.equal(lease('thumbnail', 'a').path, '/files/a/thumbnail?v=v1')
  await act(async () => harness.requests[0].resolve({ url: '/preview/normal', version: 'source', recovery }))
  await act(async () => lease('medium', 'a').resolve('blob:medium-a'))
  const medium = container.querySelector('img[src="blob:medium-a"]')
  await load(medium)
  assert.equal(medium.dataset.visible, 'true')
})

test('owner viewer automatically uses a partial recovered image without original fallback', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  assert.equal(harness.requests.length, 1)
  await act(async () => lease('thumbnail', 'a').resolve('blob:thumb-a'))
  assert.ok(container.querySelector('img[src="blob:thumb-a"]') === null)
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovered', version: 'source-v1',
    recovery: { mimeType: 'image/gif', outcome: 'PARTIAL', version: 'artifact-v1', coverage: { frames: 2, totalFrames: null, missingTail: true } } }))
  const image = container.querySelector('img[src="/preview/recovered"]')
  assert.ok(image)
  await load(image)
  assert.equal(image.dataset.visible, 'true')
  assert.match(container.textContent, /Incomplete recovered preview/)
  assert.match(container.textContent, /First 2 frames only/)
  assert.ok(container.querySelector('img[src="blob:medium-a"]') === null)
})

test('owner viewer uses recovered video without direct, remux, HLS or embed fallback', async () => {
  setup()
  harness.manifest = { state: 'ready', hls: 'https://provider/hls', remux: 'https://provider/remux' }
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovered', version: 'source-v1',
    driveUrl: 'https://provider/embed', directUrl: 'https://provider/raw', originalUrl: '/preview/original',
    recovery: { mimeType: 'video/mp4', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  assert.equal(harness.player.src, '/preview/recovered')
  assert.equal(harness.player.downloadUrl, null)
  assert.equal(typeof harness.player.onDownloadOriginal, 'function')
  assert.equal(harness.player.directUrl, undefined)
  assert.equal(harness.player.driveUrl, undefined)
  assert.equal(harness.player.hls, undefined)
  assert.match(container.textContent, /Incomplete recovered preview/)
  let refreshed
  await act(async () => { refreshed = harness.player.onRefresh(); await Promise.resolve() })
  const changedOutcome = assert.rejects(refreshed, /replaced/)
  await act(async () => harness.requests[1].resolve({ url: '/preview/recovered-new', version: 'source-v1',
    recovery: { mimeType: 'video/mp4', outcome: 'NORMAL', version: 'artifact-v1' } }))
  await changedOutcome
  await act(async () => { refreshed = harness.player.onRefresh(); await Promise.resolve() })
  const rejected = assert.rejects(refreshed, /replaced/)
  await act(async () => harness.requests[2].resolve({ url: '/preview/raw', version: 'source-v1' }))
  await rejected
})


test('automatic owner lookup does not load the original image until requested', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  assert.equal(harness.requests.length, 1)
  await act(async () => harness.requests[0].resolve({ url: '/preview/original-a', version: 'source-v1' }))
  assert.ok(container.querySelector('img[src="/preview/original-a"]') === null)
  await click('Zoom in')
  assert.equal(harness.requests.length, 2)
  await act(async () => harness.requests[1].resolve({ url: '/preview/original-a', version: 'source-v1' }))
  assert.ok(container.querySelector('img[src="/preview/original-a"]'))
})


test('an unavailable recovery lookup fails closed and retries instead of showing the original', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  await act(async () => lease('thumbnail', 'a').resolve('blob:thumb-a'))
  await act(async () => harness.requests[0].reject(new Error('unavailable')))
  assert.ok(container.querySelector('img[src="blob:thumb-a"]') === null)
  assert.match(container.textContent, /Unable to check preview/)
  await click('Retry')
  assert.equal(harness.requests.length, 2)
  await act(async () => harness.requests[1].resolve({ url: '/preview/recovery', version: 'v1',
    recovery: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  assert.ok(container.querySelector('img[src="/preview/recovery"]'))
})

test('a selected recovery cannot silently switch to original on a later access request', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovery', version: 'v1',
    recovery: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  await click('Zoom in')
  await act(async () => harness.requests[1].resolve({ url: '/preview/raw', version: 'v1' }))
  assert.ok(container.querySelector('img[src="/preview/raw"]') === null)
  assert.ok(container.querySelector('img[src="/preview/recovery"]'))
  assert.match(container.textContent, /Incomplete recovered preview/)
})


test('effective kind opens a generic source as recovered video, without changing its original mime', async () => {
  setup()
  const file = { ...photo('v'), mimeType: 'application/octet-stream',
    presentation: { mimeType: 'video/mp4', outcome: 'PARTIAL', version: 'artifact-v1' } }
  await act(async () => root.render(createElement(MediaViewer, { ...props([file]), preferRecovery: true })))
  assert.equal(file.mimeType, 'application/octet-stream')
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovered', originalUrl: '/preview/original', version: 'source-v1',
    recovery: { mimeType: 'video/mp4', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  assert.equal(harness.player.src, '/preview/recovered')
  assert.equal(harness.player.downloadUrl, null)
  assert.equal(typeof harness.player.onDownloadOriginal, 'function')
  assert.match(container.textContent, /Incomplete recovered preview/)
})

test('a stale effective presentation never falls back to a misdeclared original', async () => {
  setup()
  const file = { ...photo('v'), mimeType: 'video/mp4',
    presentation: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }
  await act(async () => root.render(createElement(MediaViewer, { ...props([file]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'source-v1' }))
  assert.ok(container.querySelector('img[src="/preview/original"]') === null)
  assert.ok(container.querySelector('[data-mock-player]') === null)
  assert.match(container.textContent, /Unable to check preview/)
})

test('People-style viewers ignore effective-kind metadata when recovery is disabled', async () => {
  setup()
  const file = { ...photo('v'), mimeType: 'video/mp4',
    presentation: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }
  await act(async () => root.render(createElement(MediaViewer, props([file]))))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'source-v1' }))
  assert.equal(harness.player.src, '/preview/original')
})


test('recovered player starts a native original download without buffering file bytes', async () => {
  setup()
  await act(async () => auth.setAuthSession({ sessionId: 'session', accessToken: 'access', user: { id: 'owner' } }))
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovered', version: 'source-v1',
    recovery: { mimeType: 'video/mp4', outcome: 'NORMAL', version: 'artifact-v1' } }))
  const clicks = []
  const anchor = spyOn(dom.window.HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
    clicks.push({ href: this.href, name: this.download, referrerPolicy: this.referrerPolicy })
  })
  onTestFinished(() => anchor.mockRestore())
  const requests = []
  globalThis.fetch.mockImplementation(async (url, options) => {
    requests.push({ url: String(url), options })
    const response = Response.json({ path: '/files/original-attachment/header.payload.signature' })
    response.blob = () => { throw new Error('file bytes must not be buffered') }
    return response
  })
  await act(async () => { harness.player.onDownloadOriginal(); await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.equal(requests.length, 1)
  assert.match(requests[0].url, /\/files\/v\/original-attachment-token$/)
  assert.equal(requests[0].options.method, 'POST')
  assert.equal(requests[0].options.headers.get('Authorization'), 'Bearer access')
  assert.equal(clicks.length, 1)
  assert.match(clicks[0].href, /^http:\/\/localhost:4000\/files\/original-attachment\/header\.payload\.signature$/)
  assert.equal(clicks[0].name, 'v.mp4')
  assert.equal(clicks[0].referrerPolicy, 'no-referrer')
  assert.equal(harness.saved, undefined)
})

test('owner viewer download rejects a non-attachment capability path', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'source-v1' }))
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


function recoveryClock() {
  const originalSet = globalThis.setTimeout
  const originalClear = globalThis.clearTimeout
  const pending = new Map()
  let nextId = 0
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 30_000) return originalSet(callback, delay, ...args)
    const id = { recoveryTimer: ++nextId }
    pending.set(id, () => callback(...args))
    return id
  }
  globalThis.clearTimeout = id => {
    if (pending.has(id)) pending.delete(id)
    else originalClear(id)
  }
  return {
    get size() { return pending.size },
    tick() {
      const entry = pending.entries().next().value
      assert.ok(entry, 'expected a recovery polling timer')
      pending.delete(entry[0])
      entry[1]()
    },
    restore() { globalThis.setTimeout = originalSet; globalThis.clearTimeout = originalClear },
  }
}

test('pending recovery leaves original video playing and switches automatically when ready', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'source-v1',
    recoveryState: { state: 'checking', stage: 'reading', bytes: '1024', totalBytes: '2048' } }))
  assert.equal(harness.player.src, '/preview/original')
  assert.match(container.textContent, /Reading media.*1.00 KB \/ 2.00 KB/)
  assert.equal(harness.clock.size, 1)
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await act(async () => harness.requests[1].resolve({ url: '/preview/new-original', version: 'source-v1',
    recoveryState: { state: 'checking', stage: 'verifying' } }))
  assert.equal(harness.player.src, '/preview/original')
  assert.match(container.textContent, /Verifying recovery/)
  assert.equal(harness.clock.size, 1)
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await act(async () => harness.requests[2].resolve({ url: '/preview/derivative', version: 'source-v1',
    recovery: { mimeType: 'video/mp4', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  assert.equal(harness.player.src, '/preview/derivative')
  assert.match(container.textContent, /Incomplete recovered preview/)
  assert.equal(harness.clock.size, 0)
})

test('unavailable recovery does not poll or block the original preview', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'unavailable' } }))
  assert.equal(harness.player.src, '/preview/original')
  assert.match(container.textContent, /Recovery unavailable/)
  assert.equal(harness.clock.size, 0)
})

test('pending polling aborts on navigation and does not apply late results', async () => {
  setup()
  harness.clock = recoveryClock()
  const files = [video('v'), video('w')]
  await act(async () => root.render(createElement(MediaViewer, { ...props(files), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original-v', version: 'v1', recoveryState: { state: 'checking' } }))
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  const old = harness.requests[1]
  await act(async () => root.render(createElement(MediaViewer, { ...props(files, 1), preferRecovery: true })))
  assert.equal(old.signal.aborted, true)
  assert.equal(harness.clock.size, 0)
  await act(async () => harness.requests.at(-1).resolve({ url: '/preview/original-w', version: 'w1' }))
  assert.equal(harness.player.src, '/preview/original-w')
})

test('a changed source during polling invalidates rather than switching content', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'checking' } }))
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await act(async () => harness.requests[1].resolve({ url: '/preview/other', version: 'v2',
    recovery: { mimeType: 'video/mp4', outcome: 'NORMAL', version: 'other-artifact' } }))
  assert.match(container.textContent, /no longer available/)
  assert.equal(harness.clock.size, 0)
})

test('pending image automatically switches to a verified video presentation', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'checking' } }))
  assert.match(container.textContent, /Checking media/)
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await act(async () => harness.requests[1].resolve({ url: '/preview/recovered-video', version: 'v1',
    recovery: { mimeType: 'video/mp4', outcome: 'NORMAL', version: 'artifact-v1' } }))
  assert.equal(harness.player.src, '/preview/recovered-video')
  assert.equal(harness.clock.size, 0)
})

test('People viewer never polls even if a response carries recovery state', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, props([video('v')]))))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'checking' } }))
  assert.equal(harness.player.src, '/preview/original')
  assert.equal(harness.clock.size, 0)
  assert.doesNotMatch(container.textContent, /Checking media/)
})


test('transient recovery polling failure is nonblocking and retries at the bounded interval', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'checking' } }))
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await act(async () => harness.requests[1].reject(new Error('offline')))
  assert.equal(harness.player.src, '/preview/original')
  assert.match(container.textContent, /Checking media/)
  assert.equal(harness.clock.size, 1)
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await act(async () => harness.requests[2].resolve({ url: '/preview/original-new', version: 'v1', recoveryState: { state: 'unavailable' } }))
  assert.equal(harness.player.src, '/preview/original')
  assert.match(container.textContent, /Recovery unavailable/)
  assert.equal(harness.clock.size, 0)
})

test('closing a pending viewer cancels its scheduled recovery recheck', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'checking' } }))
  assert.equal(harness.clock.size, 1)
  await act(async () => root.unmount())
  root = undefined
  assert.equal(harness.clock.size, 0)
  assert.equal(harness.requests.length, 1)
})


test('descriptor without a listing hint immediately changes an image viewer into video', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  const oldThumbnail = lease('thumbnail', 'a')
  const oldMedium = lease('medium', 'a')
  await act(async () => harness.requests[0].resolve({ url: '/preview/video', version: 'v1',
    recovery: { mimeType: 'video/mp4', outcome: 'NORMAL', version: 'artifact-v1' } }))
  assert.equal(harness.player.src, '/preview/video')
  assert.equal(harness.player.directUrl, undefined)
  assert.equal(oldThumbnail.released, true)
  assert.equal(oldMedium.released, true)
  assert.ok(container.querySelector('button[aria-label="Zoom in"]') === null)
})

test('descriptor without a listing hint immediately changes a video viewer into image', async () => {
  setup()
  await act(async () => root.render(createElement(MediaViewer, { ...props([video('v')]), preferRecovery: true })))
  const oldThumbnail = lease('thumbnail', 'v')
  await act(async () => harness.requests[0].resolve({ url: '/preview/image', version: 'v1',
    recovery: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  const image = container.querySelector('img[src="/preview/image"]')
  assert.ok(image)
  await load(image)
  assert.equal(image.dataset.visible, 'true')
  assert.ok(container.querySelector('[data-mock-player]') === null)
  assert.ok(container.querySelector('button[aria-label="Zoom in"]'))
  assert.equal(oldThumbnail.released, true)
  assert.equal(lease('medium', 'v'), undefined)
  assert.match(container.textContent, /Incomplete recovered preview/)
})

test('a listing-marked recovery never acquires the old thumbnail or medium', async () => {
  setup()
  const file = { ...photo('a'), presentation: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }
  await act(async () => root.render(createElement(MediaViewer, { ...props([file]), preferRecovery: true })))
  assert.equal(lease('thumbnail', 'a'), undefined)
  assert.equal(lease('medium', 'a'), undefined)
  await act(async () => harness.requests[0].resolve({ url: '/preview/recovered', version: 'v1',
    recovery: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } }))
  assert.ok(container.querySelector('img[src="/preview/recovered"]'))
})

test('the filmstrip requests only the listed repair and never prefetches its original thumbnail or medium', async () => {
  setup()
  const version = 'b'.repeat(64)
  const restricted = { ...photo('b'), presentation: { mimeType: 'image/gif', outcome: 'PARTIAL', version } }
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a'), restricted]), preferRecovery: true })))
  assert.equal(lease('thumbnail', 'b', 'prefetch'), undefined)
  assert.equal(lease('medium', 'b', 'prefetch'), undefined)
  assert.deepEqual(harness.leases.filter(item => item.path.includes('/files/b/')).map(item => item.path),
    [`/files/b/thumbnail?v=v1.${version}`])
})


test('a stale original access response cannot override a recovery accepted by a concurrent poll', async () => {
  setup()
  harness.clock = recoveryClock()
  await act(async () => root.render(createElement(MediaViewer, { ...props([photo('a')]), preferRecovery: true })))
  await act(async () => harness.requests[0].resolve({ url: '/preview/original', version: 'v1', recoveryState: { state: 'checking' } }))
  await act(async () => { harness.clock.tick(); await Promise.resolve() })
  await click('Zoom in')
  assert.equal(harness.requests.length, 3)
  await act(async () => {
    harness.requests[1].resolve({ url: '/preview/recovered', version: 'v1',
      recovery: { mimeType: 'image/jpeg', outcome: 'PARTIAL', version: 'artifact-v1' } })
    await Promise.resolve()
    harness.requests[2].resolve({ url: '/preview/original-new', version: 'v1', recoveryState: { state: 'checking' } })
    await Promise.resolve()
  })
  assert.ok(container.querySelector('img[src="/preview/recovered"]'))
  assert.ok(container.querySelector('img[src="/preview/original-new"]') === null)
  assert.doesNotMatch(container.textContent, /Unable to load original preview/)
  assert.match(container.textContent, /Incomplete recovered preview/)
  assert.equal(harness.clock.size, 0)
})
