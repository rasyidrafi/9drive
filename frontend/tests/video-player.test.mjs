import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, VideoPlayer, resolveVideoAsset, googlePreviewUrl, resumePosition, readVideoSettings, fixedLevelIndex
let root, container
const delay = () => new Promise(resolve => setTimeout(resolve, 10))
const srcAlias = { find: '@', replacement: fileURLToPath(new URL('../src', import.meta.url)) }

beforeAll(async () => {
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
    resolve: { alias: [srcAlias, { find: /^hls\.js$/, replacement: mock }, { find: /^@videojs\/react\/video$/, replacement: fileURLToPath(new URL('./fixtures/videojs.mock.tsx', import.meta.url)) }] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  ;({ default: VideoPlayer, resolveVideoAsset, googlePreviewUrl, resumePosition, readVideoSettings, fixedLevelIndex } =
    await vite.ssrLoadModule('/src/components/drive/VideoPlayer.tsx'))
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
  container = undefined
  localStorage.clear()
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render(props, wrap = child => child) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => { root.render(wrap(createElement(VideoPlayer, props))) })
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

async function addContextMenu() {
  // The lightweight skin mock omits the packaged skin's kept-mounted menu.
  const menu = document.createElement('div')
  menu.className = 'media-context-menu-content'
  menu.setAttribute('role', 'menu')
  await act(async () => { container.querySelector('.video-skin').append(menu); await delay() })
  return menu
}
function thumbnailButtons(scope) {
  return [...scope.querySelectorAll('button')].filter(node => /thumbnail/i.test(node.textContent))
}
function mockFrameCallbacks() {
  const proto = window.HTMLVideoElement.prototype
  const request = proto.requestVideoFrameCallback, cancel = proto.cancelVideoFrameCallback
  const requests = []
  proto.requestVideoFrameCallback = function (callback) {
    const entry = { video: this, callback, id: requests.length + 1 }
    requests.push(entry)
    return entry.id
  }
  proto.cancelVideoFrameCallback = function (id) {
    const entry = requests.find(item => item.id === id)
    if (entry) entry.cancelled = true
  }
  return {
    requests,
    present(element, mediaTime, age = 0) {
      const entry = requests.find(item => item.video === element && !item.used && !item.cancelled)
      assert.ok(entry, 'a video frame callback is pending')
      entry.used = true
      entry.callback(performance.now() - age, { mediaTime })
    },
    restore() { proto.requestVideoFrameCallback = request; proto.cancelVideoFrameCallback = cancel },
  }
}
function mockPause(element) {
  element.pause = function () {
    this.pauseCount = (this.pauseCount ?? 0) + 1
    Object.defineProperty(this, 'paused', { configurable: true, value: true })
  }
}

test('resolves relative and capability-prefixed assets without rebasing unrelated URLs', () => {
  assert.equal(resolveVideoAsset({ asset: 'hls/master.m3u8', originalSrc: '/api/preview/old', currentSrc: '/api/preview/new' }), '/api/preview/new/hls/master.m3u8')
  assert.equal(resolveVideoAsset({ asset: '/api/preview/old/hls/master.m3u8', originalSrc: '/api/preview/old', currentSrc: '/api/preview/new' }), '/api/preview/new/hls/master.m3u8')
  assert.equal(resolveVideoAsset({ asset: 'https://9drive.test/api/preview/old/frames.vtt', originalSrc: '/api/preview/old', currentSrc: '/api/preview/new' }), '/api/preview/new/frames.vtt')
  assert.equal(resolveVideoAsset({ asset: '/api/preview/older/hls.m3u8', originalSrc: '/api/preview/old', currentSrc: '/api/preview/new' }), '/api/preview/older/hls.m3u8')
  assert.equal(resolveVideoAsset({ asset: 'https://cdn.test/video.m3u8', originalSrc: '/api/preview/old', currentSrc: '/api/preview/new' }), 'https://cdn.test/video.m3u8')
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

test('selects fixed portrait and landscape levels without exceeding the requested box', () => {
  const levels = [{ width: 720, height: 1280 }, { width: 1080, height: 1920 }, { width: 2160, height: 3840 }]
  assert.equal(fixedLevelIndex(levels, 1080), 1)
  assert.equal(fixedLevelIndex(levels, 720), 0)
  assert.equal(fixedLevelIndex([{ width: 1920, height: 1080 }], 720), -1)
})

test('initial timestamp waits for video metadata and pauses without a detection', async () => {
  const { TimedDetectionsProvider } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const { positionKey } = await vite.ssrLoadModule('/src/components/drive/video-player-utils.ts')
  localStorage.setItem(positionKey('alice', 'movie'), '120')
  await render({ src: '/preview/movie', title: 'Movie.mp4', accountId: 'alice', resumeKey: 'movie' }, child => createElement(TimedDetectionsProvider,
    { playable: true, video: true, initialTimestampMs: 1500 }, child))
  const element = video()
  mockPause(element)
  position(0, false)
  assert.equal(element.currentTime, 0)
  assert.equal(element.pauseCount, undefined)
  Object.defineProperty(element, 'readyState', { configurable: true, value: 1 })
  await act(async () => element.dispatchEvent(new window.Event('loadedmetadata')))
  assert.equal(element.currentTime, 1.5)
  assert.equal(element.paused, true)
  await ready()
  assert.equal(element.currentTime, 1.5)
  assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
})

test('face markers pause and seek, and only the presented frame gets an overlay inside letterboxing', async () => {
  const { TimedDetectionsProvider, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const frames = mockFrameCallbacks()
  function LoadMarkers() {
    const { setMarkers } = useTimedDetections()
    const face = { label: 'Face', score: 1, box: [0.1, 0.2, 0.3, 0.4], timestampMs: 1500, isFace: true }
    return createElement('button', { onClick: () => setMarkers([face, { ...face, label: 'Object', isFace: false }]) }, 'Load detections')
  }
  try {
    await render({ src: '/preview/movie', title: 'Movie.mp4' }, child => createElement(TimedDetectionsProvider,
      { playable: true, video: true }, createElement(LoadMarkers), child))
    const element = video()
    mockPause(element)
    position(0, false)
    for (const [key, value] of Object.entries({ readyState: 2, clientWidth: 500, clientHeight: 400, videoWidth: 400, videoHeight: 200 })) {
      Object.defineProperty(element, key, { configurable: true, value })
    }
    await act(async () => container.querySelector('button').click())
    const timeline = container.querySelector('.media-time-slider [data-testid="detection-markers"]')
    assert.equal(timeline.children.length, 1)
    assert.match(timeline.firstChild.getAttribute('aria-label'), /face.*1500/)
    // A stream can ignore a seek until the first playable range arrives.
    let seekable = false
    let playhead = 0
    Object.defineProperty(element, 'currentTime', {
      configurable: true, get: () => playhead, set: value => { if (seekable) playhead = value },
    })
    await act(async () => timeline.firstChild.click())
    assert.equal(element.currentTime, 0)
    seekable = true
    await act(async () => element.dispatchEvent(new window.Event('canplay')))
    assert.equal(element.currentTime, 1.5)
    assert.equal(element.paused, true)
    assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
    await act(async () => frames.present(element, 1.499))
    assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
    await act(async () => frames.present(element, 1.5))
    const overlay = container.querySelector('[data-testid="timed-overlay"]')
    assert.match(overlay.textContent, /Face/)
    assert.equal(overlay.parentElement.style.top, '75px')
    assert.equal(overlay.parentElement.style.height, '250px')
    await act(async () => element.dispatchEvent(new window.Event('seeking')))
    assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
    Object.defineProperty(element, 'seeking', { configurable: true, value: true })
    await act(async () => frames.present(element, 1.5))
    assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
    Object.defineProperty(element, 'seeking', { configurable: true, value: false })
    await act(async () => element.dispatchEvent(new window.Event('seeked')))
    assert.ok(container.querySelector('[data-testid="timed-overlay"]'))
    await act(async () => frames.present(element, 1.499))
    assert.ok(container.querySelector('[data-testid="timed-overlay"]'))
    assert.equal(timeline.firstChild.getAttribute('aria-current'), 'true')
  } finally { frames.restore() }
})

test('Show at zero and repeated marker clicks reveal the first frame after a browser resize', async () => {
  const { TimedDetectionsProvider, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const face = { label: 'Face', score: 1, box: [0.1, 0.2, 0.3, 0.4], timestampMs: 0, isFace: true }
  function Actions() {
    const { setMarkers, show } = useTimedDetections()
    return createElement('button', { onClick: () => { setMarkers([face]); show(face) } }, 'Show')
  }
  const original = globalThis.ResizeObserver
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback }
    observe(target) {
      if (target.tagName === 'VIDEO') this.callback([{ contentRect: Object.create({ width: 500, height: 400 }) }])
    }
    disconnect() {}
    unobserve() {}
  }
  try {
    await render({ src: '/preview/movie', title: 'Movie.mp4' }, child => createElement(TimedDetectionsProvider,
      { playable: true, video: true }, createElement(Actions), child))
    const element = video()
    mockPause(element)
    position(0)
    for (const [key, value] of Object.entries({ readyState: 2, videoWidth: 400, videoHeight: 200 })) {
      Object.defineProperty(element, key, { configurable: true, value })
    }
    await act(async () => container.querySelector('button').click())
    const overlay = () => container.querySelector('[data-testid="timed-overlay"]')
    assert.equal(overlay().parentElement.style.height, '250px')
    await act(async () => element.dispatchEvent(new window.Event('seeking')))
    assert.ok(overlay() === null)
    await act(async () => container.querySelector('.folio-detection-marker').click())
    assert.ok(overlay())
  } finally { globalThis.ResizeObserver = original }
})

test('frame step buttons are not offered', async () => {
  await render({ src: '/preview/movie', title: 'Movie.mp4' })
  const labels = [...container.querySelectorAll('button')].map(node => node.textContent)
  assert.ok(!labels.includes('Previous frame'))
  assert.ok(!labels.includes('Next frame'))
})

test('prefers HLS, lazily supplies the local HLS engine, and downloads the original', async () => {
  await render({ src: '/preview/old', hls: '/preview/old/hls/master.m3u8', storyboard: 'frames.vtt', title: 'Movie.mp4' })
  assert.equal(source(), '/preview/old/hls/master.m3u8')
  assert.ok(video().querySelector('track[label=thumbnails]') === null)
  assert.equal(container.querySelector('a').getAttribute('href'), '/preview/old')
  assert.ok(video().engine)
})

test('a preview-only video keeps the original download separate from playback', async () => {
  let downloads = 0
  await render({ src: '/preview/preview-only', downloadUrl: null, onDownloadOriginal: () => { downloads++ }, title: 'Movie.mp4' })
  assert.equal(source(), '/preview/preview-only')
  assert.ok(container.querySelector('a') === null)
  const download = [...container.querySelectorAll('button')].find(node => node.textContent.includes('Download original'))
  assert.ok(download)
  await act(async () => download.click())
  assert.equal(downloads, 1)
})

test('places subtitle and settings controls in the player toolbar and restores focus on Escape', async () => {
  await render({ src: '/preview/movie', title: 'Movie.mp4', accountId: 'owner' })
  assert.ok(![...container.querySelectorAll('.folio-video-popup button')].some(node => ['Previous', 'Next'].includes(node.textContent)))
  assert.equal(container.querySelectorAll('.folio-video-actions .media-button-icon').length, 2)
  assert.ok(container.querySelector('.folio-video-tools') === null)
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
  assert.ok(document.activeElement === subtitles)
})

test('adds thumbnail commands to Video.js context menu and Settings only when enabled', async () => {
  const calls = []
  const props = { src: '/preview/movie', title: 'Movie.mp4' }
  await render(props)
  const menu = await addContextMenu()
  const settings = container.querySelector('[aria-label="Settings"]')
  await act(async () => settings.click())
  assert.equal(thumbnailButtons(container).length, 0)
  await rerender({ ...props, onThumbnailAction: (...args) => calls.push(args) })
  const popup = container.querySelector('.folio-video-popup')
  assert.deepEqual(thumbnailButtons(menu).map(item => item.textContent), [
    'Use this frame as thumbnail', 'Reposition thumbnail', 'Restore automatic thumbnail',
  ])
  assert.ok(thumbnailButtons(menu).every(item => item.getAttribute('role') === 'menuitem'))
  assert.equal(thumbnailButtons(popup).length, 3)
  await act(async () => thumbnailButtons(menu)[1].click())
  await act(async () => thumbnailButtons(popup)[2].click())
  assert.deepEqual(calls, [['position'], ['restore']])
  assert.equal(popup.hidden, true)
  assert.ok(document.activeElement === settings)
  await rerender(props)
  assert.equal(thumbnailButtons(container).length, 0)
})

test('picks the presented frame, pauses, and supplies a bounded canvas preview', async () => {
  const frames = mockFrameCallbacks()
  const proto = window.HTMLCanvasElement.prototype
  const getContext = proto.getContext, toDataURL = proto.toDataURL
  const calls = [], draws = []
  proto.getContext = function () { return { drawImage: (...args) => draws.push({ canvas: this, args }) } }
  proto.toDataURL = () => 'data:image/jpeg;base64,preview'
  try {
    await render({ src: '/preview/movie', title: 'Movie.mp4', onThumbnailAction: (...args) => calls.push(args) })
    const element = video()
    position(10.5, false)
    mockPause(element)
    Object.defineProperties(element, {
      readyState: { configurable: true, value: 2 }, videoWidth: { configurable: true, value: 3840 }, videoHeight: { configurable: true, value: 2160 },
    })
    frames.present(element, 10.457)
    const menu = await addContextMenu()
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.equal(element.pauseCount, 1)
    assert.deepEqual(calls, [['frame', { timestampMs: 10457, src: 'data:image/jpeg;base64,preview' }]])
    assert.equal(draws.length, 1)
    assert.deepEqual([draws[0].canvas.width, draws[0].canvas.height], [1280, 720])
    assert.equal(draws[0].args[0], element)
  } finally { frames.restore(); proto.getContext = getContext; proto.toDataURL = toDataURL }
})

test('the mobile Settings frame command pauses and returns the fallback timestamp', async () => {
  const calls = []
  await render({ src: '/preview/movie', title: 'Movie.mp4', onThumbnailAction: (...args) => calls.push(args) })
  position(8.375, false)
  mockPause(video())
  const settings = container.querySelector('[aria-label="Settings"]')
  await act(async () => settings.click())
  const popup = container.querySelector('.folio-video-popup')
  await act(async () => thumbnailButtons(popup)[0].click())
  assert.equal(popup.hidden, true)
  assert.equal(video().pauseCount, 1)
  assert.deepEqual(calls, [['frame', { timestampMs: 8375, src: undefined }]])
})

test('falls back after seeks and stale frame callbacks, including CORS-tainted video', async () => {
  const frames = mockFrameCallbacks()
  const proto = window.HTMLCanvasElement.prototype
  const getContext = proto.getContext, toDataURL = proto.toDataURL
  const calls = []
  let draws = 0
  proto.getContext = () => ({ drawImage() { draws++ } })
  proto.toDataURL = () => { throw new window.DOMException('Tainted', 'SecurityError') }
  try {
    await render({ src: '/preview/movie', title: 'Movie.mp4', onThumbnailAction: (...args) => calls.push(args) })
    const element = video()
    position(14.04, false)
    mockPause(element)
    Object.defineProperties(element, {
      readyState: { configurable: true, value: 2 }, videoWidth: { configurable: true, value: 100 }, videoHeight: { configurable: true, value: 100 },
    })
    const menu = await addContextMenu()
    frames.present(element, 14.001, 500)
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.deepEqual(calls.pop(), ['frame', { timestampMs: 14040, src: undefined }])

    // A paused frame stays valid; seeking invalidates it even if playback is paused.
    position(15.04, true)
    frames.present(element, 15.001, 2000)
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.deepEqual(calls.pop(), ['frame', { timestampMs: 15001, src: undefined }])
    const oldRequest = frames.requests.find(item => item.video === element && !item.used && !item.cancelled)
    await act(async () => element.dispatchEvent(new window.Event('seeking')))
    assert.equal(oldRequest.cancelled, true)
    position(42.25, true)
    // A callback already queued before the seek cannot describe its new frame.
    oldRequest.callback(performance.now(), { mediaTime: 15.001 })
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.deepEqual(calls.pop(), ['frame', { timestampMs: 42250, src: undefined }])
    frames.present(element, 42.208)
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.deepEqual(calls.pop(), ['frame', { timestampMs: 42208, src: undefined }])
    position(77.125, true)
    Object.defineProperty(element, 'seeking', { configurable: true, value: true })
    const previousDraws = draws
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.deepEqual(calls.pop(), ['frame', { timestampMs: 77125, src: undefined }])
    assert.equal(draws, previousDraws) // Do not preview a frame from an unfinished seek.
  } finally { frames.restore(); proto.getContext = getContext; proto.toDataURL = toDataURL }
})

test('never exposes thumbnail actions on the external Google player', async () => {
  const calls = []
  await render({ src: '/preview/movie', title: 'Movie.mp4', driveUrl: 'https://drive.google.com/file/d/abc/preview', onThumbnailAction: (...args) => calls.push(args) })
  await select('Quality', 'drive')
  assert.ok(container.querySelector('iframe'))
  assert.equal(thumbnailButtons(container).length, 0)
  assert.ok(container.querySelector('.media-context-menu-content') === null)
  assert.deepEqual(calls, [])
  await act(async () => [...container.querySelectorAll('button')].find(node => node.textContent === 'Play with 9Drive').click())
  assert.equal(thumbnailButtons(container).length, 3)
})

test('loop toggles native repeat without restarting playback and survives source changes', async () => {
  await render({ src: '/preview/movie', title: 'Movie.mp4', hls: 'master.m3u8' })
  const original = video()
  assert.equal(original.loop, false)
  const toggle = async () => {
    await act(async () => container.querySelector('.folio-video-actions [aria-label="Settings"]').click())
    const row = container.querySelector('.folio-video-popup [role=checkbox]')
    await act(async () => row.click())
    assert.equal(row.getAttribute('aria-checked'), String(video().loop))
    assert.equal(container.querySelector('.folio-video-popup').hidden, false)
  }
  await toggle()
  assert.ok(video() === original)
  assert.equal(video().loop, true)
  await select('Quality', 'original')
  assert.equal(video().loop, true)
  await toggle()
  assert.equal(video().loop, false)
})

test('uses the HLS engine even when native HLS is advertised', async () => {
  const original = window.HTMLMediaElement.prototype.canPlayType
  window.HTMLMediaElement.prototype.canPlayType = () => 'probably'
  try {
    await render({ src: '/preview/a', hls: 'master.m3u8', title: 'Movie.mp4' })
    assert.ok(video().engine)
    assert.equal(source(), '/preview/a/master.m3u8')
  } finally { window.HTMLMediaElement.prototype.canPlayType = original }
})

test('renews HLS and restores time, playing state and selected quality', async () => {
  let requests = 0
  await render({ src: '/preview/old', hls: '/preview/old/hls/master.m3u8', poster: '/preview/old/poster.webp', storyboard: 'frames.vtt', qualities: [720, 1080], title: 'Movie.mp4', onRefresh: async () => { requests++; return '/preview/new' } })
  const old = video().engine
  position(143, false)
  assert.equal(old.manualLevel, 1)
  await select('Quality', '720')
  assert.ok(video().engine === old)
  assert.equal(video().engine.manualLevel, 0)
  assert.equal(video().currentTime, 143)
  await fail()
  assert.ok(old.destroyed)
  assert.equal(requests, 1)
  assert.equal(source(), '/preview/new/hls/master.m3u8')
  assert.equal(video().getAttribute('poster'), '/preview/new/poster.webp')
  assert.ok(video().querySelector('track[label=thumbnails]') === null)
  await ready()
  assert.equal(video().currentTime, 143)
  assert.equal(video().playCount, 1)
  assert.equal(video().engine.manualLevel, 0)
  assert.equal(video().engine.startedAt, 143)
  // An immediate second failure must not silently load an original.
  await fail()
  assert.equal(requests, 1)
  assert.equal(source(), '/preview/new/hls/master.m3u8')
  assert.match(container.querySelector('[role=alert]').textContent, /Retry/)
})

test('renews a rejected preview once when the browser reports an unsupported source', async () => {
  let requests = 0
  await render({ src: '/preview/old', title: 'movie.mp4', onRefresh: async () => { requests++; return '/preview/new' } })
  await fail(4)
  assert.equal(source(), '/preview/new')
  await fail(4)
  assert.equal(requests, 1)
  assert.match(container.querySelector('[role=alert]').textContent, /Retry/)
})

test('uses fixed 1080p instead of a signed original; Original preserves playback position', async () => {
  await render({ src: '/preview/old', directUrl: 'https://s3.test/signed', hls: '/preview/old/hls/master.m3u8', qualities: [720, 1080], title: 'a.mp4' })
  assert.equal(source(), '/preview/old/hls/master.m3u8')
  assert.equal(video().engine.manualLevel, 1)
  assert.deepEqual([...container.querySelector('select[aria-label="Video quality"]').options].map(option => option.textContent), ['1080p', '720p', 'Original'])
  position(599.75, false)
  await select('Quality', 'original')
  assert.equal(source(), 'https://s3.test/signed')
  position(0)
  await ready()
  assert.equal(video().currentTime, 599.75)
  assert.equal(video().playCount, 1)
})

test('pending and failed previews hide playback controls even with a known signed original', async () => {
  let retried = 0
  const props = { src: '/preview/old', directUrl: 'https://s3.test/signed', title: 'a.mp4', onRetryPreview: () => retried++ }
  await render({ ...props, manifestState: 'pending' })
  assert.ok(video() === null)
  assert.match(document.body.textContent, /Video is preparing/)
  assert.ok(container.querySelector('button, select, .folio-video-tools') === null)
  assert.ok(document.querySelector('[aria-label="Video quality"]') === null)
  await rerender({ ...props, manifestState: 'failed', hls: 'stale.m3u8', safeOriginal: true })
  assert.ok(video() === null)
  assert.match(document.body.textContent, /Video preparation failed/)
  const retry = container.querySelector('.folio-video-screen .folio-video-preview-status button')
  assert.equal(retry?.textContent, 'Check preview')
  await act(async () => retry.click())
  assert.equal(retried, 1)
  assert.ok(container.querySelector('.folio-video-tools') === null)
  assert.ok(document.querySelector('[aria-label="Video quality"]') === null)
  await rerender({ ...props, manifestState: 'ready', remux: 'preview.mp4' })
  assert.equal(source(), '/preview/old/preview.mp4')
  await select('Quality', 'original')
  assert.equal(source(), 'https://s3.test/signed')
})

test('parses actual SigV4 expiry from signed direct URLs', async () => {
  const { previewUrlExpiresAt } = await vite.ssrLoadModule('/src/components/drive/video-player-utils.ts')
  const url = 'https://s3.test/video?X-Amz-Date=20260101T000000Z&X-Amz-Expires=120'
  assert.equal(previewUrlExpiresAt(url), Date.parse('2026-01-01T00:00:00Z') + 120_000)
  assert.equal(previewUrlExpiresAt('https://s3.test/video'), undefined)
  assert.equal(previewUrlExpiresAt(undefined), undefined)
})

test('renews a direct URL from structured refresh metadata before its signed expiry', async () => {
  let requests = 0
  const oldUrl = 'https://s3.test/old?X-Amz-Date=20260101T000000Z&X-Amz-Expires=300'
  const freshUrl = 'https://s3.test/new?X-Amz-Date=20260101T000000Z&X-Amz-Expires=300'
  await render({
    src: '/preview/old', directUrl: oldUrl, directExpiresAt: Date.now() + 900,
    title: 'a.mp4',
    onRefresh: async () => {
      requests++
      return { url: '/preview/new', version: 'v1', directUrl: freshUrl, directExpiresAt: Date.now() + 300_000 }
    },
  })
  assert.equal(source(), oldUrl)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 1_050)) })
  assert.equal(requests, 1)
  assert.equal(source(), freshUrl)
})

test('structured renewal updates both the capability base and the original direct URL', async () => {
  let requests = 0
  await render({
    src: '/preview/old', hls: '/preview/old/hls/master.m3u8', qualities: [720, 1080],
    directUrl: 'https://s3.test/old', title: 'a.mp4',
    onRefresh: async () => {
      requests++
      return { url: '/preview/new', version: 'v1', directUrl: 'https://s3.test/new', directExpiresAt: Date.now() + 300_000 }
    },
  })
  await fail()
  assert.equal(requests, 1)
  assert.equal(source(), '/preview/new/hls/master.m3u8')
  await select('Quality', 'original')
  assert.equal(source(), 'https://s3.test/new')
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
  const props = { src: '/preview/old', remux: '/preview/old/media/remux.mp4', title: 'a.mp4', accountId: 'alice', resumeKey: 'file:v1' }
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
  await select('Quality', 'drive')
  const driveFrame = container.querySelector('iframe')
  assert.equal(driveFrame.src, 'https://drive.google.com/file/d/abc/preview')
  assert.equal(driveFrame.getAttribute('sandbox'), 'allow-scripts allow-same-origin')
  assert.ok(container.querySelector('.folio-video-tools') === null)
  await act(async () => [...container.querySelectorAll('button')].find(node => node.textContent === 'Play with 9Drive').click())
  await ready()
  assert.equal(video().currentTime, 65)
  assert.equal(video().playCount, undefined)
  await select('Quality', 'original')
  assert.equal(source(), '/preview/a')
  assert.ok(!('preference' in readVideoSettings('alice')))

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

test('browser controls keep HLS playback when the enhanced controls fail', async () => {
  window.__failSkin = true
  const originalError = console.error
  console.error = () => {} // React reports errors caught by an error boundary.
  try {
    await render({ src: '/preview/a', hls: 'hls/master.m3u8', title: 'a.mp4' })
    const video = container.querySelector('video')
    assert.ok(video?.controls)
    assert.equal(source(), '/preview/a/hls/master.m3u8')
    assert.ok(video.engine)
    assert.ok(container.querySelector('button, select, .folio-video-tools') === null)
    await fail()
    assert.equal(source(), '/preview/a/hls/master.m3u8')
    assert.ok(container.querySelector('video').controls)
  } finally { console.error = originalError; window.__failSkin = false }
})

test('keeps header frame capture without adding a native fallback toolbar', async () => {
  window.__failSkin = true
  const originalError = console.error
  console.error = () => {}
  const calls = []
  const captureRef = { current: null }
  try {
    await render({ src: '/preview/a', title: 'a.mp4', captureRef, onThumbnailAction: (...args) => calls.push(args) })
    position(17.321, false)
    Object.defineProperty(video(), 'readyState', { value: 2 })
    mockPause(video())
    assert.deepEqual(thumbnailButtons(container), [])
    assert.equal(captureRef.current(), true)
    assert.equal(video().pauseCount, 1)
    assert.deepEqual(calls, [['frame', { timestampMs: 17321, src: undefined }]])
  } finally { console.error = originalError; window.__failSkin = false }
})

test('cancels frame observation when the player source is replaced', async () => {
  const frames = mockFrameCallbacks()
  try {
    const calls = []
    await render({ src: '/preview/a', hls: 'master.m3u8', title: 'a.mp4', onThumbnailAction: (...args) => calls.push(args) })
    const oldVideo = video()
    position(5, false)
    const pending = frames.requests.find(item => item.video === oldVideo)
    await select('Quality', 'original')
    assert.ok(video() !== oldVideo)
    assert.equal(pending.cancelled, true)
    // A late callback from the retired element must not overwrite the new position.
    pending.callback(performance.now(), { mediaTime: 99 })
    position(25.5, true)
    mockPause(video())
    const menu = await addContextMenu()
    await act(async () => thumbnailButtons(menu)[0].click())
    assert.deepEqual(calls, [['frame', { timestampMs: 25500, src: undefined }]])
  } finally { frames.restore() }
})

test('the real Video.js context menu registers and keyboard-activates thumbnail items', async () => {
  const saved = new Map()
  const setGlobal = (key, value) => {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  for (const key of ['Element', 'Node', 'MutationObserver', 'CustomEvent', 'Event', 'KeyboardEvent', 'AbortController', 'AbortSignal', 'navigator']) {
    setGlobal(key, window[key])
  }
  setGlobal('getComputedStyle', window.getComputedStyle.bind(window))
  setGlobal('requestAnimationFrame', callback => setTimeout(() => callback(performance.now()), 0))
  setGlobal('cancelAnimationFrame', clearTimeout)
  setGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const matchMedia = window.matchMedia
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  // JSDOM exposes arrays instead of browser AudioTrackList/TextTrackList event targets.
  const media = window.HTMLMediaElement.prototype
  const audioTracks = Object.getOwnPropertyDescriptor(media, 'audioTracks')
  const textTracks = Object.getOwnPropertyDescriptor(media, 'textTracks')
  Object.defineProperty(media, 'audioTracks', { configurable: true, get: () => undefined })
  Object.defineProperty(media, 'textTracks', { configurable: true, get: () => undefined })
  let realVite, realRoot, realContainer
  try {
    realVite = await createServer({
      configFile: false, envFile: false,
      resolve: { alias: [srcAlias] },
      server: { middlewareMode: true, hmr: false, ws: false, watch: null }, optimizeDeps: { noDiscovery: true },
    })
    const { default: RealVideoPlayer } = await realVite.ssrLoadModule('/src/components/drive/VideoPlayer.tsx')
    realContainer = document.createElement('div')
    document.body.append(realContainer)
    realRoot = createRoot(realContainer)
    const calls = []
    await act(async () => realRoot.render(createElement(RealVideoPlayer, {
      src: '/preview/movie', title: 'Movie.mp4', onThumbnailAction: (...args) => calls.push(args),
    })))
    for (let i = 0; i < 100 && !realContainer.querySelector('.media-context-menu-content button[role="menuitem"]'); i++) await act(delay)
    await act(delay) // Video.js discovers authored items with a MutationObserver.
    const skin = realContainer.querySelector('.video-skin')
    const menu = realContainer.querySelector('.media-context-menu-content')
    const items = thumbnailButtons(menu)
    assert.equal(items.length, 3)
    assert.ok(items.every(item => item.hasAttribute('data-item')))
    assert.ok(menu.querySelector('[role="menuitemcheckbox"]')) // Existing player controls remain.
    await act(async () => {
      skin.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 20, clientY: 20 }))
      await delay()
    })
    assert.equal(realContainer.querySelector('.media-context-menu-popup').hidden, false)
    await act(async () => {
      items[0].focus()
      items[0].dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'ArrowDown' }))
    })
    assert.ok(document.activeElement === items[1])
    await act(async () => {
      items[1].dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' }))
    })
    assert.deepEqual(calls, [['position']])
    for (let i = 0; i < 10 && !realContainer.querySelector('.media-context-menu-popup').hidden; i++) await act(delay)
    assert.equal(realContainer.querySelector('.media-context-menu-popup').hidden, true)
    const trigger = realContainer.querySelector('.folio-video-actions [aria-label="Settings"]')
    await act(async () => {
      trigger.focus()
      trigger.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'F10', shiftKey: true }))
      trigger.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }))
      await delay()
    })
    assert.equal(realContainer.querySelector('.media-context-menu-popup').hidden, false)
    await act(async () => {
      items[0].focus()
      items[0].dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Escape' }))
    })
    for (let i = 0; i < 10 && !realContainer.querySelector('.media-context-menu-popup').hidden; i++) await act(delay)
    assert.equal(realContainer.querySelector('.media-context-menu-popup').hidden, true)
    assert.ok(document.activeElement === trigger)
  } finally {
    if (realRoot) await act(async () => realRoot.unmount())
    await delay() // Video.js defers instance destruction to a macrotask for StrictMode.
    realContainer?.remove()
    await realVite?.close()
    Object.defineProperty(media, 'audioTracks', audioTracks)
    Object.defineProperty(media, 'textTracks', textTracks)
    window.matchMedia = matchMedia
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
  }
})
