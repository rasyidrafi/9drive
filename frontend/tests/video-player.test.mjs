import assert from 'node:assert/strict'
import { after, afterEach, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, VideoPlayer, resolveVideoAsset, googlePreviewUrl, resumePosition, readVideoSettings, bandwidthCapIndex
let root, container
const delay = () => new Promise(resolve => setTimeout(resolve, 10))

before(async () => {
  process.env.NODE_ENV = 'development' // React's production build does not provide act().
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.HTMLVideoElement = dom.window.HTMLVideoElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  window.HTMLMediaElement.prototype.play = async function () { this.playCount = (this.playCount ?? 0) + 1 }
  const mock = fileURLToPath(new URL('./fixtures/hls.mock.mjs', import.meta.url))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: [{ find: /^hls\.js$/, replacement: mock }, { find: /^@videojs\/react\/video$/, replacement: fileURLToPath(new URL('./fixtures/videojs.mock.tsx', import.meta.url)) }] },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  ;({ default: VideoPlayer, resolveVideoAsset, googlePreviewUrl, resumePosition, readVideoSettings, bandwidthCapIndex } =
    await vite.ssrLoadModule('/src/components/drive/VideoPlayer.tsx'))
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
  container = undefined
  localStorage.clear()
})
after(async () => { await vite?.close(); dom?.window.close() })

async function render(props) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root.render(createElement(VideoPlayer, props)) })
  for (let i = 0; i < 50 && (!container.querySelector('video') || !source()); i++) {
    await act(delay)
  }
}
async function rerender(props) { await act(async () => root.render(createElement(VideoPlayer, props))) }
const video = () => container.querySelector('video')
const source = () => video().engine?.url ?? video().getAttribute('src')
function position(currentTime, paused = true) {
  video().currentTime = currentTime
  Object.defineProperties(video(), { paused: { configurable: true, value: paused }, duration: { configurable: true, value: 600 } })
}
async function fail(code = 2) {
  await act(async () => {
    if (video().engine) video().engine.events.error(null, { fatal: true, type: 'network' })
    else {
      Object.defineProperty(video(), 'error', { configurable: true, value: { code } })
      video().dispatchEvent(new window.Event('error'))
    }
  })
}
async function ready() { await act(async () => video().dispatchEvent(new window.Event('canplay'))) }
async function select(label, value) {
  const control = [...container.querySelectorAll('label')].find(node => node.textContent.startsWith(label)).querySelector('select')
  control.value = value
  await act(async () => control.dispatchEvent(new window.Event('change', { bubbles: true })))
}

test('resolves relative and capability-prefixed assets without rebasing unrelated URLs', () => {
  assert.equal(resolveVideoAsset('hls/master.m3u8', '/api/preview/old', '/api/preview/new'), '/api/preview/new/hls/master.m3u8')
  assert.equal(resolveVideoAsset('/api/preview/old/hls/master.m3u8', '/api/preview/old', '/api/preview/new'), '/api/preview/new/hls/master.m3u8')
  assert.equal(resolveVideoAsset('https://9drive.test/api/preview/old/frames.vtt', '/api/preview/old', '/api/preview/new'), '/api/preview/new/frames.vtt')
  assert.equal(resolveVideoAsset('/api/preview/older/hls.m3u8', '/api/preview/old', '/api/preview/new'), '/api/preview/older/hls.m3u8')
  assert.equal(resolveVideoAsset('https://cdn.test/video.m3u8', '/api/preview/old', '/api/preview/new'), 'https://cdn.test/video.m3u8')
})

test('validates the Google embed host and path and resets near-complete playback', () => {
  assert.equal(googlePreviewUrl('https://drive.google.com/file/d/abc_123/preview?tracking=1'), 'https://drive.google.com/file/d/abc_123/preview')
  for (const url of ['https://drive.google.com.evil.test/file/d/x/preview', 'http://drive.google.com/file/d/x/preview', 'https://drive.google.com/file/d/x/view', 'javascript:alert(1)']) {
    assert.equal(googlePreviewUrl(url), undefined)
  }
  assert.equal(resumePosition(99, 100), 0)
  assert.equal(resumePosition(3, 100), 0)
  assert.equal(resumePosition(80, 100), 80)
  assert.equal(resumePosition(100, Infinity), 0)
})

test('bandwidth-saving caps ABR at the highest available tier up to 480p', () => {
  assert.equal(bandwidthCapIndex([{ height: 360 }, { height: 480 }, { height: 720 }]), 1)
  assert.equal(bandwidthCapIndex([{ height: 720 }, { height: 1080 }]), 0)
  assert.equal(bandwidthCapIndex([{ height: 0 }]), -1)
})

test('prefers HLS, lazily supplies the local HLS engine, and downloads the original', async () => {
  await render({ src: '/preview/old', hls: '/preview/old/hls/master.m3u8', storyboard: 'frames.vtt', title: 'Movie.mp4' })
  assert.equal(source(), '/preview/old/hls/master.m3u8')
  assert.equal(video().querySelector('track[label=thumbnails]').getAttribute('src'), '/preview/old/frames.vtt')
  assert.equal(container.querySelector('a').getAttribute('href'), '/preview/old')
  assert.ok(video().engine)
})

test('places subtitle and settings controls in the player toolbar and restores focus on Escape', async () => {
  await render({ src: '/preview/movie', title: 'Movie.mp4', accountId: 'owner' })
  assert.equal(container.querySelector('.folio-video-tools'), null)
  const toolbar = container.querySelector('.video-controls-primary')
  const settings = toolbar.querySelector('[aria-label="Settings"]')
  const subtitles = toolbar.querySelector('[aria-label="Subtitles"]')
  const popup = document.getElementById(settings.getAttribute('aria-controls'))
  assert.ok(popup.hidden)
  await act(async () => settings.click())
  assert.equal(popup.hidden, false)
  await select('Playback speed', '1.5')
  assert.equal(video().playbackRate, 1.5)
  await act(async () => subtitles.click())
  assert.equal(document.activeElement.textContent, 'Add subtitles')
  await act(async () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  assert.ok(popup.hidden)
  assert.equal(document.activeElement, subtitles)
})

test('loop toggles native repeat without restarting playback and survives source changes', async () => {
  await render({ src: '/preview/movie', title: 'Movie.mp4', hls: 'master.m3u8' })
  const original = video()
  assert.equal(original.loop, false)
  const toggle = async () => {
    await act(async () => container.querySelector('.folio-video-actions [aria-label="Settings"]').click())
    await act(async () => container.querySelector('.folio-video-popup input[type=checkbox]').click())
  }
  await toggle()
  assert.equal(video(), original)
  assert.equal(video().loop, true)
  await select('Source', 'original')
  assert.equal(video().loop, true)
  await toggle()
  assert.equal(video().loop, false)
})

test('uses native HLS when supported without loading an MSE engine', async () => {
  const original = window.HTMLMediaElement.prototype.canPlayType
  window.HTMLMediaElement.prototype.canPlayType = () => 'probably'
  try {
    await render({ src: '/preview/a', hls: 'master.m3u8', title: 'Movie.mp4' })
    assert.equal(video().engine, undefined)
    assert.equal(source(), '/preview/a/master.m3u8')
  } finally { window.HTMLMediaElement.prototype.canPlayType = original }
})

test('renews HLS and restores time, playing state and selected quality', async () => {
  let requests = 0
  await render({ src: '/preview/old', hls: '/preview/old/hls/master.m3u8', poster: '/preview/old/poster.webp', storyboard: 'frames.vtt', title: 'Movie.mp4', onRefresh: async () => { requests++; return '/preview/new' } })
  const old = video().engine
  position(143, false)
  const quality = container.querySelector('select[aria-label="Video quality"]')
  quality.value = '1'
  await act(async () => quality.dispatchEvent(new window.Event('change', { bubbles: true })))
  await fail()
  assert.ok(old.destroyed)
  assert.equal(requests, 1)
  assert.equal(source(), '/preview/new/hls/master.m3u8')
  assert.equal(video().getAttribute('poster'), '/preview/new/poster.webp')
  assert.equal(video().querySelector('track[label=thumbnails]').getAttribute('src'), '/preview/new/frames.vtt')
  await ready()
  assert.equal(video().currentTime, 143)
  assert.equal(video().playCount, 1)
  assert.equal(video().engine.manualLevel, 1)
  // An immediate second failure falls back to the proxy instead of refreshing forever.
  await fail()
  assert.equal(requests, 1)
  assert.equal(source(), '/preview/new')
})

test('falls back from direct delivery to the proxy and handles a denied renewal', async () => {
  let requests = 0
  await render({ src: '/preview/old', directUrl: 'https://s3.test/signed', title: 'a.mp4', onRefresh: async () => { requests++; throw new Error('denied') } })
  position(20, false)
  await fail()
  assert.equal(requests, 0)
  assert.equal(source(), '/preview/old')
  await ready()
  assert.equal(video().currentTime, 20)
  await fail()
  assert.equal(requests, 1)
  assert.match(container.querySelector('[role=alert]').textContent, /Could not renew access/)
  assert.match(container.textContent, /Retry/)
})

test('rebases a capability-backed remux on renewal and preserves a paused position on prop updates', async () => {
  const props = { src: '/preview/old', directUrl: '/preview/old/media/remux.mp4', title: 'a.mp4', accountId: 'alice', resumeKey: 'file:v1' }
  await render(props)
  position(42)
  await rerender({ ...props, src: '/preview/new' })
  assert.equal(source(), '/preview/new/media/remux.mp4')
  await ready()
  assert.equal(video().currentTime, 42)
  assert.equal(video().playCount, undefined)
})

test('keeps local history scoped to an account and version; public playback stores nothing', async () => {
  const props = { src: '/preview/one', title: 'one.mp4', accountId: 'alice', resumeKey: 'file:v1' }
  await render(props)
  position(120)
  await act(async () => video().dispatchEvent(new window.Event('pause')))
  assert.equal([...Object.values(localStorage)].includes('120'), true)
  await act(async () => root.unmount())
  root = createRoot(container)
  await act(async () => root.render(createElement(VideoPlayer, props)))
  await ready()
  assert.equal(video().currentTime, 120)
  await rerender({ ...props, accountId: 'bob' })
  await ready()
  assert.equal(video().currentTime, 0)
  await rerender({ ...props, resumeKey: 'file:v2' })
  await ready()
  assert.equal(video().currentTime, 0)
  localStorage.clear()
  await rerender({ src: '/public/share', title: 'public.mp4' })
  position(200)
  await act(async () => video().dispatchEvent(new window.Event('pause')))
  assert.equal(localStorage.length, 0)
})

test('switches sources, isolates keyboard shortcuts, and offers manual Drive recovery', async () => {
  let bubbled = 0
  await render({ src: '/preview/a', hls: 'hls/master.m3u8', title: 'a.mp4', driveUrl: 'https://drive.google.com/file/d/abc/preview', accountId: 'alice' })
  const onKey = () => bubbled++
  document.addEventListener('keydown', onKey, { once: true })
  await act(async () => container.querySelector('select').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true })))
  document.removeEventListener('keydown', onKey)
  assert.equal(bubbled, 0)
  position(65)
  await select('Source', 'drive')
  assert.equal(container.querySelector('iframe').src, 'https://drive.google.com/file/d/abc/preview')
  await act(async () => [...container.querySelectorAll('button')].find(node => node.textContent === 'Play with 9Drive').click())
  await ready()
  assert.equal(video().currentTime, 65)
  assert.equal(video().playCount, undefined)
  await select('Preference', 'original')
  assert.equal(source(), '/preview/a')
  assert.equal(readVideoSettings('alice').preference, 'original')
  await select('Preference', 'bandwidth')
  assert.equal(video().engine.autoLevelCapping, 1)

})

test('ignores a late refresh after changing file identity', async () => {
  let resolve
  const refresh = new Promise(done => { resolve = done })
  await render({ src: '/preview/one', title: 'one.mp4', accountId: 'alice', resumeKey: 'one', onRefresh: () => refresh })
  await fail()
  await rerender({ src: '/preview/two', title: 'two.mp4', accountId: 'alice', resumeKey: 'two' })
  await act(async () => { resolve('/preview/renewed-one'); await refresh })
  assert.equal(source(), '/preview/two')
})

test('uses browser controls if the enhanced player fails', async () => {
  window.__failSkin = true
  const originalError = console.error
  console.error = () => {} // React reports errors caught by an error boundary.
  try {
    await render({ src: '/preview/a', hls: 'hls/master.m3u8', title: 'a.mp4' })
    const video = container.querySelector('video')
    assert.ok(video?.controls)
    assert.equal(video.getAttribute('src'), '/preview/a') // JSDOM does not support native HLS.
  } finally { console.error = originalError; window.__failSkin = false }
})
