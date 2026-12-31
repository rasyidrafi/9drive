import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { JSDOM } from 'jsdom'
import {
  MEDIA_METRICS_GLOBAL, MEDIA_METRICS_STORAGE_KEY, getMediaMetricsSnapshot,
  mediaMetricsOptedIn, resetMediaMetrics, watchMediaMetrics,
} from '../src/lib/media-metrics.ts'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

function setup(withPerf = false) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://example.test/' })
  const { window } = dom
  const clock = { time: 0 }
  const frames = []
  window.requestAnimationFrame = callback => { frames.push(callback); return frames.length }
  const flushFrames = () => { while (frames.length) for (const callback of frames.splice(0)) callback() }
  const perfInstances = []
  if (withPerf) {
    window.PerformanceObserver = class {
      constructor(callback) { this.callback = callback; this.options = null; this.connected = true; perfInstances.push(this) }
      observe(options) { this.options = options }
      disconnect() { this.connected = false }
      emit(entries) { this.callback({ getEntries: () => entries }) }
    }
  }
  const stop = watchMediaMetrics({ enabled: true, document: window.document, now: () => clock.time, exposeGlobal: true })
  const advance = ms => { clock.time += ms }
  const changeAttr = (el, name, value) => {
    if (value === null) el.removeAttribute(name); else el.setAttribute(name, value)
  }
  return { dom, window, document: window.document, clock, frames, perfInstances, stop, advance, flushFrames, changeAttr }
}

test('opt-in is off by default and accepts localStorage or query flags', () => {
  const storage = new Map(), originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const originalLocation = Object.getOwnPropertyDescriptor(globalThis, 'location')
  const location = { search: '', href: 'https://example.test/' }
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: key => storage.get(key) ?? null } })
  Object.defineProperty(globalThis, 'location', { configurable: true, value: location })
  try {
    assert.equal(mediaMetricsOptedIn(), false)
    assert.equal(typeof watchMediaMetrics({ enabled: false }), 'function')
    storage.set(MEDIA_METRICS_STORAGE_KEY, '1')
    assert.equal(mediaMetricsOptedIn(), true)
    storage.set(MEDIA_METRICS_STORAGE_KEY, 'off')
    assert.equal(mediaMetricsOptedIn(), false)
    location.search = '?media-metrics=1'
    assert.equal(mediaMetricsOptedIn(), true)
  } finally {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage); else delete globalThis.localStorage
    if (originalLocation) Object.defineProperty(globalThis, 'location', originalLocation); else delete globalThis.location
  }
})

test('viewer open, paint, ready, close and image events are measured without exposing URLs', async () => {
  const h = setup()
  const opener = h.document.createElement('button'); h.document.body.append(opener)
  opener.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }))
  h.advance(40)
  const dialog = h.document.createElement('dialog'); dialog.className = 'media-viewer'; dialog.setAttribute('open', '')
  const stage = h.document.createElement('div'); stage.className = 'media-stage'; stage.setAttribute('data-ready', 'false'); dialog.append(stage)
  h.document.body.append(dialog)
  await tick()
  h.advance(30); h.flushFrames()
  h.advance(20); stage.setAttribute('data-ready', 'true')
  await tick()
  let snapshot = h.window[MEDIA_METRICS_GLOBAL].snapshot()
  assert.equal(snapshot.counters.viewerOpens, 1)
  assert.equal(snapshot.timings.viewerOpen.min, 40)
  assert.equal(snapshot.timings.viewerPaint.min, 70)
  assert.equal(snapshot.timings.viewerReady.min, 90)
  dialog.removeAttribute('open'); await tick()
  assert.equal(h.window[MEDIA_METRICS_GLOBAL].snapshot().counters.viewerCloses, 1)

  const secret = 'https://private.example/files/secret-id/preview?token=hidden'
  const img = h.document.createElement('img'); img.src = secret
  Object.defineProperty(img, 'decode', { configurable: true, value: async () => {} })
  stage.append(img); await tick()
  h.advance(25); img.dispatchEvent(new h.window.Event('load'))
  await tick(); h.flushFrames()
  snapshot = h.window[MEDIA_METRICS_GLOBAL].snapshot()
  assert.equal(snapshot.counters.imageLoads, 1)
  assert.equal(snapshot.counters.imageDecodes, 1)
  assert.equal(snapshot.counters.imagePaints, 1)
  assert.equal(snapshot.timings.imageLoad.min, 25)
  assert.doesNotMatch(JSON.stringify(snapshot), /private\.example|secret-id|hidden|https?:/i)
  h.stop()
})

test('thumbnail ready, image error, native video seeking/stalls/errors and rVFC frames are observed', async () => {
  const h = setup()
  const thumb = h.document.createElement('span'); thumb.className = 'private-thumbnail'; thumb.setAttribute('data-ready', 'false')
  const thumbImg = h.document.createElement('img'); thumbImg.src = '/files/a/thumbnail'; thumb.append(thumbImg)
  h.document.body.append(thumb); await tick()
  h.advance(20); thumbImg.dispatchEvent(new h.window.Event('load')); h.advance(5)
  thumb.setAttribute('data-ready', 'true'); await tick()
  assert.equal(h.window[MEDIA_METRICS_GLOBAL].snapshot().timings.thumbnailPaint.min, 25)

  const video = h.document.createElement('video'); video.src = '/files/video/stream?token=hidden'
  let nextHandle = 0; const callbacks = new Map()
  video.requestVideoFrameCallback = callback => { const id = ++nextHandle; callbacks.set(id, callback); return id }
  video.cancelVideoFrameCallback = id => callbacks.delete(id)
  const fireFrame = () => { const batch = [...callbacks.values()]; callbacks.clear(); for (const callback of batch) callback() }
  h.document.body.append(video); await tick()
  h.advance(100); video.dispatchEvent(new h.window.Event('loadedmetadata'))
  h.advance(50); video.dispatchEvent(new h.window.Event('play'))
  h.advance(150); fireFrame()
  h.advance(100); video.dispatchEvent(new h.window.Event('seeking'))
  h.advance(120); fireFrame()
  h.advance(50); video.dispatchEvent(new h.window.Event('waiting'))
  h.advance(80); video.dispatchEvent(new h.window.Event('playing'))
  h.changeAttr(video, 'src', '/files/video-2/stream'); await tick()
  const broken = h.document.createElement('video'); broken.src = '/files/bad'
  Object.defineProperty(broken, 'error', { configurable: true, value: { code: 4 } })
  h.document.body.append(broken); await tick(); broken.dispatchEvent(new h.window.Event('error'))
  const snapshot = h.window[MEDIA_METRICS_GLOBAL].snapshot()
  assert.equal(snapshot.timings.videoMetadata.min, 100)
  assert.equal(snapshot.timings.videoFirstFrame.min, 150)
  assert.equal(snapshot.timings.videoPlayStart.min, 150)
  assert.equal(snapshot.timings.videoSeek.min, 120)
  assert.equal(snapshot.timings.videoStall.min, 80)
  assert.equal(snapshot.counters.videoSeeks, 1)
  assert.equal(snapshot.counters.videoSourceChanges, 1)
  assert.equal(snapshot.errors.mediaUnsupported, 1)
  assert.doesNotMatch(JSON.stringify(snapshot), /video-2|hidden|files\//i)
  h.stop()
})

test('native media and HLS quality/source switches are counted once', async () => {
  const h = setup()
  const host = h.document.createElement('div')
  const video = h.document.createElement('video'); video.src = '/files/stream'
  host.append(video); h.document.body.append(host); await tick()
  h.advance(100); video.dispatchEvent(new h.window.Event('loadedmetadata'))
  host.dispatchEvent(new h.window.Event('loaded-metadata'))
  h.advance(50); video.dispatchEvent(new h.window.Event('play')); host.dispatchEvent(new h.window.Event('play'))
  h.advance(40); video.dispatchEvent(new h.window.Event('playing')); host.dispatchEvent(new h.window.Event('playing'))
  video.dispatchEvent(new h.window.Event('stalled'))
  host.dispatchEvent(new h.window.Event('stalled'))
  video.dispatchEvent(new h.window.Event('quality-change'))
  video.src = '/files/new-source'; await tick()
  const snapshot = h.window[MEDIA_METRICS_GLOBAL].snapshot()
  assert.equal(snapshot.counters.videoMetadata, 1)
  assert.equal(snapshot.counters.videoPlays, 1)
  assert.equal(snapshot.counters.videoFirstFrames, 1)
  assert.equal(snapshot.counters.videoStalls, 1)
  assert.equal(snapshot.counters.videoQualityChanges, 1)
  assert.equal(snapshot.counters.videoSourceChanges, 1)
  h.stop()
})

test('HLS timing counts only recognized paths and never treats opaque transfers as cache hits', () => {
  const h = setup(true)
  const api = h.window[MEDIA_METRICS_GLOBAL]
  const digest = 'a'.repeat(64)
  const preview = 'https://secret.example/api/files/preview/private-token'
  const bucket = 'https://secret.example/bucket/.9drive-private/processing/01234567-1234-1234-1234-0123456789ab'
  const opaque = { initiatorType: 'fetch', startTime: 10, responseStart: 0, duration: 50, transferSize: 0, encodedBodySize: 0 }
  h.perfInstances.find(observer => observer.options?.type === 'resource').emit([
    { ...opaque, name: 'malformed' },
    { ...opaque, name: `${preview}/segments/${digest}/1080/1`, responseStart: 25, transferSize: 400 },
    { ...opaque, name: `${preview}/master.m3u8`, initiatorType: 'xmlhttprequest' },
    { ...opaque, name: `${bucket}/1080p-init.mp4/${digest}?signature=secret` },
    { ...opaque, name: `${bucket}/1080p-segment-0001.m4s/${digest}`, initiatorType: 'xmlhttprequest' },
    { ...opaque, name: `${preview}/media.json?next=${preview}/master.m3u8` },
    { ...opaque, name: `https://secret.example/1080p-segment-0001.m4s/${digest}` },
    { ...opaque, name: `${bucket}/poster.webp/${digest}` },
  ])
  const { total, video, hlsControl, hlsAsset } = api.snapshot().resources
  assert.equal(total.requests, 4)
  assert.equal(video.requests, 4)
  assert.equal(total.cached, 0)
  assert.equal(hlsControl.requests, 2)
  assert.equal(hlsControl.ttfb.mean, 15)
  assert.equal(hlsControl.bytes, 400)
  assert.equal(hlsAsset.duration.count, 2)
  assert.equal(hlsAsset.ttfb.count, 0)
  assert.equal(hlsAsset.bytes, 0)
  assert.doesNotMatch(JSON.stringify(api.snapshot()), /secret|private-token|signature|01234567|a{64}|https?:/i)
  api.reset()
  assert.equal(api.snapshot().resources.hlsAsset.requests, 0)
  assert.equal(api.snapshot().resources.hlsControl.requests, 0)
  h.stop()
})

test('PerformanceObserver aggregates bytes/TTFB/long tasks and stop removes listeners and global', async () => {
  const h = setup(true)
  const video = h.document.createElement('video'); video.src = '/files/secret'; h.document.body.append(video); await tick()
  const resources = h.perfInstances.find(observer => observer.options?.type === 'resource')
  const longTasks = h.perfInstances.find(observer => observer.options?.type === 'longtask')
  assert.ok(resources && longTasks)
  resources.emit([
    { name: 'https://secret.example/files/id', initiatorType: 'video', startTime: 10, responseStart: 30, responseEnd: 130, duration: 120, transferSize: 5000, encodedBodySize: 4000 },
    { name: 'https://secret.example/cache.jpg', initiatorType: 'img', startTime: 0, responseStart: 0, responseEnd: 0, duration: 0, transferSize: 0, encodedBodySize: 100 },
    { name: 'https://secret.example/api', initiatorType: 'fetch', startTime: 0, responseStart: 5, responseEnd: 10, duration: 10, transferSize: 999 },
  ])
  longTasks.emit([{ name: '', duration: 75 }])
  const api = h.window[MEDIA_METRICS_GLOBAL]
  let snapshot = api.snapshot()
  assert.equal(snapshot.resources.total.requests, 2)
  assert.equal(snapshot.resources.total.cached, 1)
  assert.equal(snapshot.resources.total.bytes, 5000)
  assert.equal(snapshot.resources.video.ttfb.min, 20)
  assert.equal(snapshot.counters.longTasks, 1)
  assert.equal(snapshot.timings.longTask.min, 75)
  assert.doesNotMatch(JSON.stringify(snapshot), /secret|https?:/i)
  api.reset()
  assert.equal(api.snapshot().resources.total.requests, 0)
  assert.equal(getMediaMetricsSnapshot().counters.longTasks, 0)
  resetMediaMetrics()
  h.stop()
  assert.equal(h.window[MEDIA_METRICS_GLOBAL], undefined)
  assert.equal(getMediaMetricsSnapshot().enabled, false)
  video.dispatchEvent(new h.window.Event('loadedmetadata')); await tick()
  assert.equal(h.window[MEDIA_METRICS_GLOBAL], undefined)
})
