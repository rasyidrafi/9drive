import { type PaintClock, READY_ATTRIBUTE, STAGE, THUMBNAIL, type VideoClock, VIEWER, trackImages, trackVideos, trackViewers } from './media-metrics-elements.ts'

export const MEDIA_METRICS_STORAGE_KEY = '9drive:media-metrics'
export const MEDIA_METRICS_GLOBAL = '__9driveMediaMetrics'
const BUCKETS = [{ upperMs: 25 }, { upperMs: 100 }, { upperMs: 500 }, { upperMs: 1000 }, { upperMs: 3000 }, { upperMs: 10_000 }, { upperMs: 30_000 }]
const MAX_SAMPLE_MS = 86_400_000
const MEDIAN = 0.5
const P95 = 0.95
const EVENTS = ['click', 'close', 'load', 'error', 'loadedmetadata', 'loadeddata', 'canplay', 'play', 'playing', 'pause', 'ended', 'waiting', 'stalled', 'seeking', 'seeked', 'ratechange', 'quality-change']
const SELECTOR = `img, video, ${VIEWER}, ${STAGE}, ${THUMBNAIL}`
const COUNTERS = ['viewerOpens', 'viewerCloses', 'imageLoads', 'imageFailures', 'imageDecodes', 'imagePaints', 'thumbnailPaints', 'videoElements', 'videoMetadata', 'videoFirstFrames', 'videoPlays', 'videoSeeks', 'videoStalls', 'videoErrors', 'videoQualityChanges', 'videoSourceChanges', 'longTasks']
const ERRORS = ['mediaAborted', 'mediaNetwork', 'mediaDecode', 'mediaUnsupported', 'mediaOther']
const TIMINGS = ['viewerOpen', 'viewerPaint', 'viewerReady', 'thumbnailPaint', 'imageLoad', 'imageDecode', 'imagePaint', 'videoMetadata', 'videoFirstFrame', 'videoPlayStart', 'videoSeek', 'videoStall', 'longTask']
export type MetricSummary = { count: number; total: number; min: number | null; max: number | null; mean: number | null; p50: number | null; p95: number | null }
export type ResourceSummary = { requests: number; cached: number; bytes: number; ttfb: MetricSummary; duration: MetricSummary }
export type MediaMetricsSnapshot = { version: number; enabled: boolean; uptimeMs: number; counters: Record<string, number>; errors: Record<string, number>; timings: Record<string, MetricSummary>; resources: ReturnType<typeof summarizeResources> }
export type MediaMetricsOptions = { enabled?: boolean; document?: Document; now?: () => number; exposeGlobal?: boolean }

function histogram() {
  const buckets = BUCKETS.map(({ upperMs }) => ({ upperMs, count: 0 }))
  let count = 0, total = 0, min = 0, max = 0
  const percentile = (quantile: number) => {
    let seen = 0
    const target = Math.max(1, Math.ceil(quantile * count))
    for (const bucket of buckets) {
      seen += bucket.count
      if (seen >= target) return bucket.upperMs
    }
    return max
  }
  return {
    add(value: number) {
      if (!Number.isFinite(value) || value < 0) return
      const sample = Math.min(value, MAX_SAMPLE_MS)
      const bucket = buckets.find(({ upperMs }) => sample <= upperMs)
      if (bucket) bucket.count++
      count++
      total += sample
      min = count === 1 ? sample : Math.min(min, sample)
      max = Math.max(max, sample)
    },
    summary(): MetricSummary {
      if (!count) return { count: 0, total: 0, min: null, max: null, mean: null, p50: null, p95: null }
      return { count, total, min, max, mean: total / count, p50: percentile(MEDIAN), p95: percentile(P95) }
    },
    reset() { for (const bucket of buckets) bucket.count = 0; count = total = min = max = 0 },
  }
}

function resourceStats() {
  let requests = 0, cached = 0, bytes = 0
  const ttfb = histogram(), duration = histogram()
  return {
    add(sample: { ttfb: number | null; duration: number | null; bytes: number; cached: boolean }) {
      requests++
      if (sample.cached) cached++
      if (Number.isFinite(sample.bytes) && sample.bytes > 0) bytes = Math.min(Number.MAX_SAFE_INTEGER, bytes + sample.bytes)
      if (sample.ttfb !== null) ttfb.add(sample.ttfb)
      if (sample.duration !== null) duration.add(sample.duration)
    },
    summary(): ResourceSummary { return { requests, cached, bytes, ttfb: ttfb.summary(), duration: duration.summary() } },
    reset() { requests = cached = bytes = 0; ttfb.reset(); duration.reset() },
  }
}

export function mediaMetricsOptedIn() {
  try {
    const env = (import.meta.env as Record<string, unknown> | undefined)?.VITE_MEDIA_METRICS
    if (env === '1' || env === 'true') return true
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(MEDIA_METRICS_STORAGE_KEY) : null
    if (['1', 'true', 'on'].some(value => value === stored)) return true
    const flag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('media-metrics') : null
    return ![null, '0', 'false'].includes(flag)
  } catch { return false }
}

const createResources = () => ({ total: resourceStats(), image: resourceStats(), video: resourceStats(), hlsControl: resourceStats(), hlsAsset: resourceStats() })
function summarizeResources(resources: ReturnType<typeof createResources>) {
  return { total: resources.total.summary(), image: resources.image.summary(), video: resources.video.summary(), hlsControl: resources.hlsControl.summary(), hlsAsset: resources.hlsAsset.summary() }
}
function createRecorder(now: () => number) {
  const counters = new Map(COUNTERS.map(key => [key, 0]))
  const errors = new Map(ERRORS.map(key => [key, 0]))
  const timings = new Map(TIMINGS.map(key => [key, histogram()]))
  const resources = createResources()
  const started = now()
  return {
    bump(key: string) { counters.set(key, (counters.get(key) ?? 0) + 1) },
    error(key: string) { errors.set(key, (errors.get(key) ?? 0) + 1) },
    measure(key: string, duration: number) { timings.get(key)?.add(duration) },
    resources,
    snapshot: (): MediaMetricsSnapshot => {
      const summary = Object.fromEntries(Array.from(timings, ([key, timing]) => [key, timing.summary()]))
      return { version: 1, enabled: true, uptimeMs: Math.max(0, now() - started), counters: Object.fromEntries(counters), errors: Object.fromEntries(errors), timings: summary, resources: summarizeResources(resources) }
    },
    reset() {
      for (const key of counters.keys()) counters.set(key, 0)
      for (const key of errors.keys()) errors.set(key, 0)
      for (const timing of timings.values()) timing.reset()
      for (const resource of Object.values(resources)) resource.reset()
    },
  }
}

const SEGMENT_WINDOW = /^\/(?:api\/)?files\/preview\/[\w.-]+\/segments\/[a-f0-9]{64}\/\d{1,4}\/\d{1,8}$/
const PRIVATE_HLS = /^\/(?:api\/)?files\/preview\/[\w.-]+\//
const PUBLIC_HLS = /^\/(?:api\/)?public\/files\/[\w.-]+\/preview\//
const HLS_FILE = /^(?:master\.m3u8|\d{1,4}p-(?:playlist\.m3u8|init\.mp4|segment-\d{4,8}\.m4s))$/
const SIGNED_PROCESSING = '/.9drive-private/processing/'
const SIGNED_ARTIFACT_COMPONENTS = 3
const PROCESSING_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
const ARTIFACT_NAME = /^\d{1,4}p-(?:init\.mp4|segment-\d{4,8}\.m4s)$/
const ARTIFACT_HASH = /^[a-f0-9]{64}$/

function isSignedHls(pathname: string) {
  const prefix = pathname.lastIndexOf(SIGNED_PROCESSING)
  if (prefix < 0) return false
  const parts = pathname.slice(prefix + SIGNED_PROCESSING.length).split('/')
  const [id, file, hash] = parts
  return parts.length === SIGNED_ARTIFACT_COMPONENTS && PROCESSING_ID.test(id) && ARTIFACT_NAME.test(file) && ARTIFACT_HASH.test(hash)
}

function hlsResourceKind(name: string) {
  try {
    const { protocol, pathname } = new URL(name)
    if (protocol !== 'https:' && protocol !== 'http:') return null
    if (SEGMENT_WINDOW.test(pathname)) return 'hlsControl'
    const prefix = PRIVATE_HLS.exec(pathname) ?? PUBLIC_HLS.exec(pathname)
    if (prefix && HLS_FILE.test(pathname.slice(prefix[0].length))) return pathname.endsWith('.m3u8') ? 'hlsControl' : 'hlsAsset'
    if (isSignedHls(pathname)) return 'hlsAsset'
  } catch { /* WHY: Ignore malformed resource names. */ }
  return null
}

function resourceKind({ initiatorType, name }: PerformanceResourceTiming) {
  switch (initiatorType) {
    case 'img': case 'image': return 'image'
    case 'video': case 'audio': case 'media': return 'video'
    case 'fetch': case 'xmlhttprequest': return hlsResourceKind(name)
    default: return null
  }
}
function resourceSample(resource: PerformanceResourceTiming) {
  return {
    bytes: typeof resource.transferSize === 'number' ? resource.transferSize : 0,
    // WHY: Cross-origin timing restrictions also zero transferSize, but hide body size.
    cached: resource.transferSize === 0 && resource.encodedBodySize > 0,
    ttfb: resource.responseStart > 0 ? Math.max(0, resource.responseStart - resource.startTime) : null,
    duration: Number.isFinite(resource.duration) ? resource.duration : null,
  }
}

function sampleResources(entries: PerformanceEntryList, resources: ReturnType<typeof createResources>) {
  for (const entry of entries) {
    const resource = entry as PerformanceResourceTiming
    const kind = resourceKind(resource)
    if (!kind) continue
    const sample = resourceSample(resource)
    resources.total.add(sample)
    if (kind === 'image') resources.image.add(sample)
    else resources.video.add(sample)
    if (kind === 'hlsControl') resources.hlsControl.add(sample)
    if (kind === 'hlsAsset') resources.hlsAsset.add(sample)
  }
}
function observePerformance(doc: Document, { recorder, isLive }: { recorder: ReturnType<typeof createRecorder>; isLive: () => boolean }) {
  const PerfCtor = doc.defaultView?.PerformanceObserver ?? (typeof PerformanceObserver !== 'undefined' ? PerformanceObserver : null)
  const observers: PerformanceObserver[] = []
  if (!PerfCtor) return observers
  const observe = (type: string, sample: (entries: PerformanceEntryList) => void) => {
    try {
      const observer = new PerfCtor(list => {
        if (!isLive()) return
        try { sample(list.getEntries()) } catch { /* WHY: Ignore malformed entries. */ }
      })
      try { observer.observe({ type, buffered: true }) } catch { observer.observe({ entryTypes: [type] }) }
      observers.push(observer)
    } catch { /* WHY: Not all browsers support every entry type. */ }
  }
  observe('resource', entries => sampleResources(entries, recorder.resources))
  observe('longtask', entries => {
    for (const { duration } of entries) {
      if (!Number.isFinite(duration) || duration <= 0) continue
      recorder.bump('longTasks')
      recorder.measure('longTask', duration)
    }
  })
  return observers
}

function trackElements(clock: PaintClock & VideoClock) {
  const viewers = trackViewers(clock), images = trackImages(clock), videos = trackVideos(clock)
  const markReady = (el: Element) => {
    if (el.getAttribute(READY_ATTRIBUTE) !== 'true') return
    const dialog = el.matches(STAGE) ? el.closest(VIEWER) : null
    if (dialog) viewers.ready(dialog)
    if (el.matches(THUMBNAIL)) images.thumbnail(el)
  }
  const visit = (el: Element) => {
    if (el.tagName === 'IMG') images.observe(el as HTMLImageElement)
    else if (el.tagName === 'VIDEO') videos.observe(el as HTMLVideoElement)
    if (el.matches(VIEWER)) {
      if (el.hasAttribute('open')) viewers.open(el)
      else if (viewers.isCurrent(el)) viewers.close()
    }
    markReady(el)
  }
  return {
    viewers,
    scan: (root: Document | Element) => {
      if (root.nodeType === 1 && (root as Element).matches(SELECTOR)) visit(root as Element)
      root.querySelectorAll(SELECTOR).forEach(visit)
    },
    attribute: (el: Element, name: string | null) => {
      if (el.nodeType !== 1) return
      if (name === 'src') {
        if (el.tagName === 'IMG') images.observe(el as HTMLImageElement, true)
        else if (el.tagName === 'VIDEO') videos.sourceChanged(el as HTMLVideoElement)
      } else if (name === 'open' && el.matches(VIEWER)) {
        if (el.hasAttribute('open')) viewers.open(el)
        else viewers.close()
      } else if (name === READY_ATTRIBUTE) markReady(el)
    },
    event: (input: Event) => {
      const target = input.target as Node | null
      if (target?.nodeType !== 1) return
      const el = target as Element
      if (input.type === 'click') viewers.click(el)
      else if (input.type === 'close') { if (el.matches(VIEWER)) viewers.close() }
      else if (el.tagName === 'IMG') images.event(el as HTMLImageElement, input.type)
      else if (el.tagName === 'VIDEO') videos.event(el as HTMLVideoElement, input)
    },
  }
}

function observeElements(doc: Document, clock: PaintClock & VideoClock) {
  const { viewers, scan, attribute, event } = trackElements(clock)
  const onEvent = (input: Event) => {
    if (!clock.isLive()) return
    try { event(input) } catch { /* WHY: Instrumentation must never affect the app. */ }
  }
  const observer = new (doc.defaultView?.MutationObserver ?? MutationObserver)(records => {
    if (!clock.isLive()) return
    for (const record of records) {
      try {
        if (record.type === 'attributes') attribute(record.target as Element, record.attributeName)
        else {
          record.addedNodes.forEach(node => { if (node.nodeType === 1) scan(node as Element) })
          record.removedNodes.forEach(viewers.removed)
        }
      } catch { /* WHY: One malformed mutation must not skip the rest. */ }
    }
  })
  observer.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'open', READY_ATTRIBUTE] })
  for (const type of EVENTS) doc.addEventListener(type, onEvent, true)
  scan(doc)
  return {
    viewers,
    disconnect() {
      observer.disconnect()
      for (const type of EVENTS) doc.removeEventListener(type, onEvent, true)
    },
  }
}

export function watchMediaMetrics(options: MediaMetricsOptions = {}) {
  if (!(options.enabled ?? mediaMetricsOptedIn())) return () => undefined
  const doc = options.document ?? document, win = doc.defaultView
  const now = options.now ?? (() => performance.now())
  const recorder = createRecorder(now)
  let live = true
  const isLive = () => live
  const raf = (callback: () => void) => win?.requestAnimationFrame ? win.requestAnimationFrame(callback) : setTimeout(callback, 0)
  const afterPaint = (callback: () => void) => { raf(() => raf(() => { if (live) callback() })) }
  const elements = observeElements(doc, { ...recorder, now, isLive, afterPaint })
  const observers = observePerformance(doc, { recorder, isLive })
  const { snapshot } = recorder
  const reset = () => { recorder.reset(); elements.viewers.reset() }
  const api = { version: 1, snapshot, reset }
  const host: typeof globalThis & { [MEDIA_METRICS_GLOBAL]?: typeof api } = doc.defaultView ?? globalThis
  if (options.exposeGlobal !== false) host.__9driveMediaMetrics = api
  const current = { snapshot, reset }
  activeRecorder = current
  return () => {
    if (!live) return
    live = false
    elements.disconnect()
    for (const observer of observers) observer.disconnect()
    elements.viewers.close()
    if (host.__9driveMediaMetrics === api) Reflect.deleteProperty(host, MEDIA_METRICS_GLOBAL)
    if (activeRecorder === current) activeRecorder = null
  }
}

let activeRecorder: { snapshot(): MediaMetricsSnapshot; reset(): void } | null = null
export function getMediaMetricsSnapshot(): MediaMetricsSnapshot {
  return activeRecorder?.snapshot() ?? { version: 1, enabled: false, uptimeMs: 0, counters: {}, errors: {}, timings: {}, resources: summarizeResources(createResources()) }
}
export function resetMediaMetrics() { activeRecorder?.reset() }
