import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, AnimationPlayer, TimedDetectionsProvider, animationMimeType, loadAnimationClip, animationFrameAt
let root, container
const delay = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms))
const srcAlias = { find: '@', replacement: fileURLToPath(new URL('../src', import.meta.url)) }

class FakeTrack {
  constructor({ animated, frameCount }) { this.animated = animated; this.frameCount = frameCount; this.selected = true }
}
class FakeTracks {
  constructor(track) { this.ready = Promise.resolve(); this.selectedTrack = track; this.length = track ? 1 : 0 }
}
class FakeDecoder {
  constructor(init) {
    FakeDecoder.instances.push(this)
    this.init = init
    this.closed = false
    const spec = FakeDecoder.spec
    this.tracks = new FakeTracks(spec.track ?? null)
    this.frames = spec.frames
    this.complete = true
    this.completed = init.data instanceof ReadableStream ? new Response(init.data).arrayBuffer() : Promise.resolve()
    this.gate = spec.gate
    this.throwAt = spec.throwAt
  }
  async decode({ frameIndex }) {
    if (frameIndex === 2 && this.gate) await this.gate
    if (this.throwAt === frameIndex) throw new Error('decode failed')
    const value = this.frames[frameIndex]
    const image = { displayWidth: FakeDecoder.spec.width ?? 96, displayHeight: FakeDecoder.spec.height ?? 64,
      duration: value, closed: false, close() { this.closed = true } }
    FakeDecoder.images.push(image)
    return { complete: true, image }
  }
  close() { this.closed = true }
}
FakeDecoder.instances = []
FakeDecoder.spec = { track: new FakeTrack({ animated: true, frameCount: 3 }), frames: [1_000_000, 2_000_000, 500_000] }

function installFakes({ frames = [1_000_000, 2_000_000, 500_000], decoderSpec, fetchChunks, headers = {} } = {}) {
  FakeDecoder.instances = []
  FakeDecoder.spec = decoderSpec ?? { track: new FakeTrack({ animated: true, frameCount: frames.length }), frames }
  const images = FakeDecoder.images = []
  const canvases = []
  const contexts = []
  const originalCreate = window.HTMLCanvasElement.prototype.getContext
  const originalToDataURL = window.HTMLCanvasElement.prototype.toDataURL
  window.HTMLCanvasElement.prototype.getContext = function getContext() {
    const context = {
      canvas: this,
      clears: 0,
      draws: [],
      clearRect() { this.clears += 1 },
      drawImage(source, ...args) { this.draws.push([source, ...args]) },
    }
    contexts.push(context)
    canvases.push(this)
    return context
  }
  window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,preview'
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
  const fetchMock = async (input, init) => {
    fetchMock.calls.push([input, init])
    if (fetchChunks !== undefined) {
      return {
        ok: true,
        headers: { get: (name) => headerMap.get(name.toLowerCase()) ?? null },
        body: new ReadableStream({
          start(controller) {
            for (const chunk of fetchChunks) controller.enqueue(chunk)
            controller.close()
          },
        }),
        arrayBuffer: async () => new Uint8Array(fetchChunks.flatMap((chunk) => [...chunk])).buffer,
      }
    }
    return {
      ok: true,
      headers: { get: (name) => headerMap.get(name.toLowerCase()) ?? null },
      body: null,
      arrayBuffer: async () => new ArrayBuffer(8),
    }
  }
  fetchMock.calls = []
  window.ImageDecoder = FakeDecoder
  FakeDecoder.isTypeSupported = async () => true
  window.fetch = fetchMock
  globalThis.fetch = fetchMock
  return {
    images,
    canvases,
    contexts,
    fetchMock,
    restore() {
      window.HTMLCanvasElement.prototype.getContext = originalCreate
      window.HTMLCanvasElement.prototype.toDataURL = originalToDataURL
    },
  }
}

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  globalThis.window = dom.window
  for (const name of ['Node', 'Element', 'MutationObserver', 'HTMLMediaElement', 'HTMLVideoElement', 'getComputedStyle', 'ShadowRoot', 'Document', 'HTMLButtonElement', 'HTMLInputElement', 'SVGElement', 'CustomEvent', 'PointerEvent', 'Event', 'EventTarget', 'AbortController', 'AbortSignal']) globalThis[name] = window[name]
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.matchMedia = window.matchMedia
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  globalThis.HTMLCanvasElement = dom.window.HTMLCanvasElement
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
  globalThis.requestAnimationFrame = (callback) => setTimeout(() => callback(performance.now()), 16)
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id)
  window.requestAnimationFrame = globalThis.requestAnimationFrame
  window.cancelAnimationFrame = globalThis.cancelAnimationFrame
  window.ResizeObserver = globalThis.ResizeObserver
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: [srcAlias] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ AnimationPlayer } = await vite.ssrLoadModule('/src/components/drive/AnimationPlayer.tsx'))
  ;({ TimedDetectionsProvider } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx'))
  ;({ animationMimeType, loadAnimationClip, animationFrameAt } = await vite.ssrLoadModule('/src/components/drive/animation-decode.ts'))
})

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
  container = undefined
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render(props, wrap) {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const element = createElement(AnimationPlayer, props)
  await act(async () => { root.render(wrap ? wrap(element) : element) })
  for (let i = 0; i < 50 && !container.querySelector('canvas'); i++) await act(delay)
}

function button(label) {
  return [...container.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === label || node.textContent.trim() === label)
}
function slider() { return container.querySelector('.video-skin .media-time-slider') }

test('mime gate accepts only GIF and WebP', () => {
  assert.equal(animationMimeType('image/gif'), 'image/gif')
  assert.equal(animationMimeType('IMAGE/WebP'), 'image/webp')
  assert.equal(animationMimeType(' IMAGE/GIF ; charset=binary'), 'image/gif')
  assert.equal(animationMimeType('image/png'), undefined)
  assert.equal(animationMimeType('video/mp4'), undefined)
})

test('initial timestamp pauses GIF and WebP at the decoded frame', async () => {
  for (const mimeType of ['image/gif', 'image/webp']) {
    const fakes = installFakes()
    const actions = []
    const captureRef = { current: null }
    try {
      await render({ src: '/animation', mimeType, title: 'Animation', captureRef,
        onAnimated() {}, onThumbnailAction: (...args) => actions.push(args),
      }, element => createElement(TimedDetectionsProvider, { playable: false, video: false, initialTimestampMs: 1500 }, element))
      for (let i = 0; i < 50 && !button('Play'); i++) await act(delay)
      assert.ok(button('Play'))
      await act(async () => captureRef.current())
      assert.equal(actions[0][1].timestampMs, 1000)
      assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
    } finally {
      await act(async () => root.unmount())
      root = undefined
      container.remove()
      container = undefined
      fakes.restore()
    }
  }
})

test('generic or missing MIME uses a GIF/WebP filename, not a conflicting explicit MIME', async () => {
  const { animationMime } = await vite.ssrLoadModule('/src/components/drive/media-viewer-stage-runtime.ts')
  assert.equal(animationMime({ name: 'photo.GIF', mimeType: 'image/*' }), 'image/gif')
  assert.equal(animationMime({ name: 'photo.webp', mimeType: 'application/octet-stream' }), 'image/webp')
  assert.equal(animationMime({ name: 'photo.WEBP' }), 'image/webp')
  assert.equal(animationMime({ name: 'photo.gif', mimeType: 'image/png' }), undefined)
})

test('mismatched supplied timing is replaced with decoded timing', async () => {
  const fakes = installFakes()
  try {
    const clip = await loadAnimationClip({ src: '/anim.gif', mimeType: 'image/gif', delaysMs: [5, 10] })
    assert.equal(clip.decodedMs, 3500)
    assert.deepEqual(clip.frames.map(frame => frame.startMs), [0, 1000, 3000])
  } finally { fakes.restore() }
})

test('large GIF and WebP timelines retain metadata and decode frames on demand', async () => {
  for (const mimeType of ['image/gif', 'image/webp']) {
    const frames = Array.from({ length: 250 }, () => 100_000)
    const fakes = installFakes({ frames })
    try {
      const clip = await loadAnimationClip({ src: '/large', mimeType })
      assert.ok(clip?.decodeFrame)
      assert.equal(clip.frames.length, 250)
      assert.ok(fakes.images.every(image => image.closed))
      const image = await clip.decodeFrame(245)
      assert.equal(image.closed, false)
      image.close()
      clip.close()
      assert.equal(FakeDecoder.instances[0].closed, true)
    } finally { fakes.restore() }
  }
})

test('pixel retention limit switches to on-demand without exceeding per-frame limit', async () => {
  const fakes = installFakes({ decoderSpec: {
    track: new FakeTrack({ animated: true, frameCount: 14 }), frames: Array(14).fill(100_000), width: 4000, height: 3000,
  } })
  try {
    const clip = await loadAnimationClip({ src: '/large.webp', mimeType: 'image/webp' })
    assert.ok(clip?.decodeFrame)
    assert.ok(fakes.images.every(image => image.closed))
    clip.close()
  } finally { fakes.restore() }
})

test('large on-demand animation seeks and captures the requested frame', async () => {
  const fakes = installFakes({ frames: Array(250).fill(100_000) })
  const { useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  let controls
  function Probe() { controls = useTimedDetections(); return null }
  const actions = []
  const captureRef = { current: null }
  try {
    await render({ src: '/large.gif', mimeType: 'image/gif', title: 'Large', captureRef,
      onAnimated() {}, onThumbnailAction: (...args) => actions.push(args),
    }, element => createElement(TimedDetectionsProvider, { playable: true, video: false }, createElement(Probe), element))
    await act(async () => controls.setMarkers([{ label: 'Face', isFace: true, timestampMs: 24500, score: 0.9, box: [0, 0, 1, 1] }]))
    await act(async () => slider().querySelector('.folio-detection-marker').click())
    await act(delay)
    assert.ok(button('Play'))
    await act(async () => { assert.equal(captureRef.current(), true) })
    assert.equal(actions[0][1].timestampMs, 24500)
    await act(async () => root.unmount())
    root = undefined
    assert.ok(fakes.images.every(image => image.closed))
    assert.equal(FakeDecoder.instances[0].closed, true)
  } finally { fakes.restore() }
})

test('aborting during decoding closes decoder and all frames', async () => {
  const gate = Promise.withResolvers()
  const fakes = installFakes({ decoderSpec: {
    track: new FakeTrack({ animated: true, frameCount: 3 }), frames: [100_000, 100_000, 100_000], gate: gate.promise,
  } })
  const controller = new AbortController()
  try {
    const pending = loadAnimationClip({ src: '/cancel.gif', mimeType: 'image/gif', signal: controller.signal })
    while (fakes.images.length < 2) await delay()
    controller.abort()
    gate.resolve()
    assert.equal(await pending, undefined)
    assert.ok(fakes.images.every(image => image.closed))
    assert.equal(FakeDecoder.instances[0].closed, true)
  } finally { gate.resolve(); fakes.restore() }
})

test('loadAnimationClip sums variable durations and closes every frame', async () => {
  const fakes = installFakes()
  try {
    const clip = await loadAnimationClip({ src: '/anim.gif', mimeType: 'image/gif' })
    assert.ok(clip)
    assert.deepEqual(clip.frames.map((frame) => [frame.startMs, frame.durationMs]), [[0, 1000], [1000, 2000], [3000, 500]])
    assert.equal(clip.decodedMs, 3500)
    assert.equal(animationFrameAt(clip, 999).index, 0)
    assert.equal(animationFrameAt(clip, 1000).index, 1)
    assert.equal(animationFrameAt(clip, 2999).index, 1)
    assert.equal(animationFrameAt(clip, 3000).index, 2)
    assert.equal(animationFrameAt(clip, 3500).index, 2)
    assert.ok(fakes.images.every((image) => !image.closed))
    assert.equal(FakeDecoder.instances[0].closed, true)
  } finally { fakes.restore() }
})

test('first frame and playback are available while the final frame is still decoding', async () => {
  const gate = Promise.withResolvers()
  const fakes = installFakes({ decoderSpec: {
    track: new FakeTrack({ animated: true, frameCount: 3 }), frames: [20_000, 500_000, 500_000], gate: gate.promise,
  } })
  const captureRef = { current: null }
  const actions = []
  try {
    await render({ src: '/stream.webp', delaysMs: [20, 500, 500], mimeType: 'image/webp', title: 'Stream', onAnimated() {},
      onThumbnailAction: (...args) => actions.push(args), captureRef })
    const timelineMax = () => Number(slider().querySelector('[role="slider"]').getAttribute('aria-valuemax'))
    assert.equal(timelineMax(), 1.02, 'the undecoded last frame is already included')
    assert.equal(fakes.images.length, 2)
    assert.equal(fakes.contexts[0].draws[0][0], fakes.images[0])
    await act(async () => button('Play').click())
    await act(async () => delay(80))
    await act(async () => { assert.equal(captureRef.current(), true) })
    assert.equal(actions[0][1].timestampMs, 20)
    await act(async () => gate.resolve())
    assert.equal(fakes.images.length, 3)
    assert.equal(timelineMax(), 1.02)
    await act(async () => root.unmount())
    root = undefined
    assert.ok(fakes.images.every(frame => frame.closed))
  } finally { gate.resolve(); fakes.restore() }
})

test('zero-duration ImageDecoder frames fall back to 100 ms like the server extractor', async () => {
  const fakes = installFakes({ frames: [0, null, 500_000] })
  try {
    const clip = await loadAnimationClip({ src: '/anim.webp', mimeType: 'image/webp' })
    assert.ok(clip)
    assert.deepEqual(clip.frames.map((frame) => frame.durationMs), [100, 100, 500])
  } finally { fakes.restore() }
})

test('streamed bodies without Content-Length are byte-capped and cancelled', async () => {
  const over = new Uint8Array(16 * 1024 * 1024 + 1)
  const fakes = installFakes({ fetchChunks: [over] })
  try {
    assert.equal(await loadAnimationClip({ src: '/anim.gif', mimeType: 'image/gif' }), undefined)
    assert.ok(FakeDecoder.instances.every(decoder => decoder.closed))
  } finally { fakes.restore() }
})

test('pixel caps reject before retaining an oversized clip', async () => {
  const specs = []
  for (let i = 0; i < 12; i++) specs.push(1_000_000)
  const fakes = installFakes({
    decoderSpec: { track: new FakeTrack({ animated: true, frameCount: 12 }), frames: specs, width: 5000, height: 5000 },
  })
  try {
    assert.equal(await loadAnimationClip({ src: '/anim.gif', mimeType: 'image/gif' }), undefined)
    assert.equal(fakes.images[0].closed, true)
  } finally { fakes.restore() }
})

test('a decoder error releases every retained frame', async () => {
  const fakes = installFakes({
    decoderSpec: { track: new FakeTrack({ animated: true, frameCount: 3 }), frames: [1_000_000, 1_000_000, 1_000_000], throwAt: 2 },
  })
  try {
    assert.equal(await loadAnimationClip({ src: '/anim.gif', mimeType: 'image/gif' }), undefined)
    assert.equal(fakes.images.length, 2)
    assert.ok(fakes.images.every((image) => image.closed))
  } finally { fakes.restore() }
})

test('static images render nothing and report not animated', async () => {
  const fakes = installFakes({ decoderSpec: { track: new FakeTrack({ animated: false, frameCount: 1 }), frames: [1_000_000] } })
  const calls = []
  try {
    await render({ src: '/still.gif', mimeType: 'image/gif', title: 'Still', onAnimated: (value) => calls.push(value), onThumbnailAction: () => {}, captureRef: { current: null } })
    assert.ok(container.querySelector('canvas') === null)
    assert.deepEqual(calls, [false])
  } finally { fakes.restore() }
})

test('animated GIF mounts the canvas player with Play/Pause and a seek slider', async () => {
  const fakes = installFakes()
  const animated = []
  const actions = []
  const captureRef = { current: null }
  try {
    await render({
      src: '/movie.gif', mimeType: 'image/gif', title: 'Movie.gif',
      onAnimated: (value) => animated.push(value),
      onThumbnailAction: (...args) => actions.push(args),
      captureRef,
    })
    assert.deepEqual(animated, [true])
    assert.ok(container.querySelector('canvas'))
    assert.ok(button('Play'))
    assert.ok(slider())
    assert.ok(container.querySelector('.video-skin .animation-canvas'))
    assert.ok(button('Use this frame as thumbnail').closest('[hidden]'))
    await act(async () => button('Settings').click())
    assert.equal(captureRef.current(), true)
    assert.deepEqual(actions, [['frame', { timestampMs: 0, src: 'data:image/jpeg;base64,preview' }]])
    await act(async () => button('Use this frame as thumbnail').click())
    assert.equal(actions.length, 2)
    assert.equal(actions[1][0], 'frame')
  } finally { fakes.restore() }
})

test('seeking pauses, steps frames, and timed detections seek the head', async () => {
  const fakes = installFakes()
  const actions = []
  const captureRef = { current: null }
  const { useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  let controls
  function Probe() { controls = useTimedDetections(); return null }
  try {
    await render({
      src: '/movie.gif', mimeType: 'image/gif', title: 'Movie.gif',
      onAnimated: () => {},
      onThumbnailAction: (...args) => actions.push(args),
      captureRef,
    }, (element) => createElement(TimedDetectionsProvider, { playable: true, video: false }, createElement(Probe), element))
    const marker = { label: 'Face', isFace: true, timestampMs: 1000, score: 0.9, box: [0, 0, 1, 1] }
    await act(async () => controls.setMarkers([marker, { ...marker, isFace: false, label: 'Person' }]))
    const points = slider().querySelectorAll('.folio-detection-marker')
    assert.equal(points.length, 2)
    assert.equal(points[0].style.left, points[1].style.left)
    assert.deepEqual([...points].map(point => point.dataset.paired), ['top', 'bottom'])
    await act(async () => points[0].click())
    assert.ok(button('Play'))
    assert.equal(captureRef.current(), true)
    assert.equal(actions[0][1].timestampMs, 1000)
  } finally { fakes.restore() }
})

test('loop control toggles player state without frame step buttons', async () => {
  const fakes = installFakes()
  try {
    await render({
      src: '/movie.gif', mimeType: 'image/gif', title: 'Movie.gif',
      onAnimated: () => {}, onThumbnailAction: () => {}, captureRef: { current: null },
    })
    await act(async () => button('Settings').click())
    const labels = [...container.querySelectorAll('button')].map(node => node.textContent.trim())
    assert.ok(!labels.includes('Previous frame'))
    assert.ok(!labels.includes('Next frame'))
    await act(async () => button('Loop video').click())
    assert.equal(button('Loop video').getAttribute('aria-checked'), 'false')
  } finally { fakes.restore() }
})
