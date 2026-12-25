export const MEDIA_METRICS_STORAGE_KEY = '9drive:media-metrics'
export const MEDIA_METRICS_GLOBAL = '__9driveMediaMetrics'
const BOUNDS = [25, 100, 500, 1000, 3000, 10_000, 30_000]
const EVENTS = ['click', 'close', 'load', 'error', 'loadedmetadata', 'loadeddata', 'canplay', 'play', 'playing', 'pause', 'ended', 'waiting', 'stalled', 'seeking', 'seeked', 'ratechange', 'quality-change']
const SELECTOR = 'img, video, .media-viewer, .media-stage, .private-thumbnail'
export type MetricSummary = { count: number; total: number; min: number | null; max: number | null; mean: number | null; p50: number | null; p95: number | null }
export type ResourceSummary = { requests: number; cached: number; bytes: number; ttfb: MetricSummary; duration: MetricSummary }
export type MediaMetricsSnapshot = { version: number; enabled: boolean; uptimeMs: number; counters: Record<string, number>; errors: Record<string, number>; timings: Record<string, MetricSummary>; resources: { total: ResourceSummary; image: ResourceSummary; video: ResourceSummary } }
export type MediaMetricsOptions = { enabled?: boolean; document?: Document; now?: () => number; exposeGlobal?: boolean }

function histogram() {
  const buckets = new Array<number>(BOUNDS.length + 1).fill(0); let count = 0, total = 0, min = 0, max = 0
  return {
    add(value: number) {
      if (!Number.isFinite(value) || value < 0) return
      const v = Math.min(value, 86_400_000); let i = 0
      while (i < BOUNDS.length && v > BOUNDS[i]) i++
      buckets[i]++; count++; total += v; if (count === 1 || v < min) min = v; if (v > max) max = v
    },
    summary(): MetricSummary {
      if (!count) return { count: 0, total: 0, min: null, max: null, mean: null, p50: null, p95: null }
      const p = (q: number) => { let seen = 0; const target = Math.max(1, Math.ceil(q * count)); for (let i = 0; i < buckets.length; i++) if ((seen += buckets[i]) >= target) return i < BOUNDS.length ? BOUNDS[i] : max; return max }
      return { count, total, min, max, mean: total / count, p50: p(.5), p95: p(.95) }
    },
    reset() { buckets.fill(0); count = total = min = max = 0 },
  }
}
function resourceStats() {
  let requests = 0, cached = 0, bytes = 0; const ttfb = histogram(), duration = histogram()
  return {
    add(s: { ttfb: number | null; duration: number | null; bytes: number; cached: boolean }) {
      requests++; if (s.cached) cached++
      if (Number.isFinite(s.bytes) && s.bytes > 0) bytes = Math.min(Number.MAX_SAFE_INTEGER, bytes + s.bytes)
      if (s.ttfb !== null) ttfb.add(s.ttfb); if (s.duration !== null) duration.add(s.duration)
    },
    summary(): ResourceSummary { return { requests, cached, bytes, ttfb: ttfb.summary(), duration: duration.summary() } },
    reset() { requests = cached = bytes = 0; ttfb.reset(); duration.reset() },
  }
}
export function mediaMetricsOptedIn() {
  try {
    const env = import.meta.env as Record<string, unknown> | undefined
    if (env?.VITE_MEDIA_METRICS === '1' || env?.VITE_MEDIA_METRICS === 'true') return true
    const stored = typeof localStorage !== 'undefined' ? localStorage.getItem(MEDIA_METRICS_STORAGE_KEY) : null
    if (stored === '1' || stored === 'true' || stored === 'on') return true
    const flag = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('media-metrics') : null
    return flag !== null && flag !== '0' && flag !== 'false'
  } catch { return false }
}
function blankSnapshot(): MediaMetricsSnapshot { const r = () => resourceStats().summary(); return { version: 1, enabled: false, uptimeMs: 0, counters: {}, errors: {}, timings: {}, resources: { total: r(), image: r(), video: r() } } }

export function watchMediaMetrics(options: MediaMetricsOptions = {}) {
  if (!(options.enabled ?? mediaMetricsOptedIn())) return () => {}
  const doc = options.document ?? document, win = doc.defaultView
  const now = options.now ?? (() => performance.now())
  const counts: Record<string, number> = { viewerOpens: 0, viewerCloses: 0, imageLoads: 0, imageFailures: 0, imageDecodes: 0, imagePaints: 0, thumbnailPaints: 0, videoElements: 0, videoMetadata: 0, videoFirstFrames: 0, videoPlays: 0, videoSeeks: 0, videoStalls: 0, videoErrors: 0, videoQualityChanges: 0, videoSourceChanges: 0, longTasks: 0 }
  const errors: Record<string, number> = { mediaAborted: 0, mediaNetwork: 0, mediaDecode: 0, mediaUnsupported: 0, mediaOther: 0 }
  const timings = { viewerOpen: histogram(), viewerPaint: histogram(), viewerReady: histogram(), thumbnailPaint: histogram(), imageLoad: histogram(), imageDecode: histogram(), imagePaint: histogram(), videoMetadata: histogram(), videoFirstFrame: histogram(), videoPlayStart: histogram(), videoSeek: histogram(), videoStall: histogram(), longTask: histogram() }
  const resources = { total: resourceStats(), image: resourceStats(), video: resourceStats() }
  type ImageState = { start: number; loaded: boolean; failed: boolean; thumb: boolean; thumbPainted: boolean }
  type VideoState = { start: number; meta: boolean; presented: boolean; first: boolean; playStart: number | null; seekStart: number | null; stallStart: number | null; frameHandle: number | null; failed: boolean }
  const images = new WeakMap<Element, ImageState>(), videos = new WeakMap<Element, VideoState>()
  let live = true, lastClick: number | null = null
  let viewer: { el: Element; start: number; painted: boolean; ready: boolean; closed: boolean } | null = null
  const started = now(), bump = (key: string) => { counts[key] = (counts[key] ?? 0) + 1 }
  const raf = (cb: () => void) => win?.requestAnimationFrame ? win.requestAnimationFrame(cb) : setTimeout(cb, 0) as unknown as number, afterPaint = (fn: () => void) => { raf(() => raf(() => { if (live) fn() })) }
  const closeViewer = () => { if (viewer && !viewer.closed) { viewer.closed = true; bump('viewerCloses') } viewer = null }
  const markReady = (el: Element) => { if (viewer && viewer.el === el && !viewer.closed && !viewer.ready) { viewer.ready = true; timings.viewerReady.add(now() - viewer.start) } }
  const openViewer = (el: Element) => {
    if (viewer) { if (viewer.el === el && !viewer.closed) return; closeViewer() }
    const opened = now(), recent = lastClick !== null && opened - lastClick >= 0 && opened - lastClick <= 5000
    const start = recent ? lastClick! : opened; lastClick = null
    viewer = { el, start, painted: false, ready: false, closed: false }
    bump('viewerOpens'); timings.viewerOpen.add(opened - start)
    afterPaint(() => { if (viewer?.el === el && !viewer.closed && !viewer.painted) { viewer.painted = true; timings.viewerPaint.add(now() - start) } })
    if (el.querySelector('.media-stage[data-ready="true"]')) markReady(el)
  }
  const onImageLoad = (img: HTMLImageElement, s: ImageState) => {
    if (!live || s.loaded || s.failed) return
    s.loaded = true; bump('imageLoads'); timings.imageLoad.add(now() - s.start)
    if (s.thumb) return
    const paint = () => afterPaint(() => { bump('imagePaints'); timings.imagePaint.add(now() - s.start) })
    if (typeof img.decode === 'function') { const start = now(); img.decode().then(() => { if (!live) return; bump('imageDecodes'); timings.imageDecode.add(now() - start); paint() }, () => {}) }
    else paint()
  }
  const observeImage = (img: HTMLImageElement, force = false) => { let s = images.get(img); if (!s || force) { s = { start: now(), loaded: false, failed: false, thumb: !!img.closest('.private-thumbnail'), thumbPainted: false }; images.set(img, s); if (img.complete && img.naturalWidth > 0) onImageLoad(img, s) } return s }
  const recordThumbnail = (el: Element) => {
    const img = el.querySelector<HTMLImageElement>('img'); if (!img) return
    const s = observeImage(img); if (s.thumbPainted) return
    s.thumbPainted = true; bump('thumbnailPaints'); timings.thumbnailPaint.add(now() - s.start)
  }
  const videoState = (el: Element): VideoState => { let s = videos.get(el); if (!s) { s = { start: now(), meta: false, presented: false, first: false, playStart: null, seekStart: null, stallStart: null, frameHandle: null, failed: false }; videos.set(el, s); bump('videoElements') } return s }
  const resetVideo = (el: Element, s: VideoState) => {
    const video = el as HTMLVideoElement
    if (s.frameHandle !== null && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(s.frameHandle)
    Object.assign(s, { start: now(), meta: false, presented: false, first: false, playStart: null, seekStart: null, stallStart: null, frameHandle: null, failed: false })
  }
  const presented = (s: VideoState) => {
    if (s.failed) return
    const at = now()
    if (!s.first) { s.first = true; bump('videoFirstFrames'); timings.videoFirstFrame.add(at - (s.playStart ?? s.start)) }
    if (s.playStart !== null) { timings.videoPlayStart.add(at - s.playStart); s.playStart = null }
    if (s.seekStart !== null) { timings.videoSeek.add(at - s.seekStart); s.seekStart = null }
    s.presented = true
  }
  const frameWatch = (el: Element, s: VideoState) => {
    const video = el as HTMLVideoElement
    if (typeof video.requestVideoFrameCallback !== 'function' || s.frameHandle !== null) return
    const handle = video.requestVideoFrameCallback(() => { if (!live || s.frameHandle !== handle) return; s.frameHandle = null; presented(s) })
    s.frameHandle = handle
  }
  const mediaEvent = (el: Element, s: VideoState, type: string, event: Event) => {
    const at = now(), hasRvfc = typeof (el as HTMLVideoElement).requestVideoFrameCallback === 'function'
    if (type === 'loadedmetadata') { if (!s.meta) { s.meta = true; bump('videoMetadata'); timings.videoMetadata.add(at - s.start) } }
    else if (type === 'play') { bump('videoPlays'); s.playStart = at; frameWatch(el, s) }
    else if (type === 'playing') {
      if (s.stallStart !== null) { timings.videoStall.add(at - s.stallStart); s.stallStart = null }
      if (hasRvfc) { if (!s.presented || s.playStart !== null || s.seekStart !== null) frameWatch(el, s) } else presented(s)
    } else if (type === 'waiting' || type === 'stalled') {
      if (s.presented && s.seekStart === null && s.stallStart === null) { s.stallStart = at; bump('videoStalls') }
    } else if (type === 'seeking') {
      if (s.stallStart !== null) s.stallStart = null
      if (s.seekStart === null) { s.seekStart = at; bump('videoSeeks'); frameWatch(el, s) }
    } else if (type === 'seeked') {
      if (hasRvfc) frameWatch(el, s)
      else if (s.seekStart !== null) { timings.videoSeek.add(at - s.seekStart); s.seekStart = null }
    } else if (type === 'pause' || type === 'ended') { s.playStart = null; s.stallStart = null }
    else if (type === 'error' && !s.failed) {
      s.failed = true; bump('videoErrors')
      const detail = (event as Event & { detail?: { code?: number } }).detail, code = (el as HTMLVideoElement).error?.code ?? detail?.code
      errors[code === 1 ? 'mediaAborted' : code === 2 ? 'mediaNetwork' : code === 3 ? 'mediaDecode' : code === 4 ? 'mediaUnsupported' : 'mediaOther']++
    }
  }
  const visit = (el: Element) => {
    if (el.tagName === 'IMG') observeImage(el as HTMLImageElement); else if (el.tagName === 'VIDEO') videoState(el)
    if (el.matches('.media-viewer')) { if (el.hasAttribute('open')) openViewer(el); else if (viewer?.el === el) closeViewer() }
    if (el.matches('.media-stage') && el.getAttribute('data-ready') === 'true') { const dialog = el.closest('.media-viewer'); if (dialog) markReady(dialog) }
    if (el.matches('.private-thumbnail') && el.getAttribute('data-ready') === 'true') recordThumbnail(el)
  }
  const scan = (root: Document | Element) => { if (root.nodeType === 1 && (root as Element).matches(SELECTOR)) visit(root as Element); root.querySelectorAll(SELECTOR).forEach(el => visit(el)) }
  const onEvent = (event: Event) => {
    if (!live) return
    try {
      const target = event.target as Node | null
      if (!target || target.nodeType !== 1) return
      const el = target as Element, type = event.type
      if (type === 'click') { if (!el.closest('.media-viewer')) lastClick = now(); return }
      if (type === 'close') { if (el.matches('.media-viewer')) closeViewer(); return }
      if (el.tagName === 'IMG') {
        if (type !== 'load' && type !== 'error') return
        const s = images.get(el) ?? observeImage(el as HTMLImageElement)
        if (type === 'load') onImageLoad(el as HTMLImageElement, s)
        else if (!s.failed) { s.failed = true; bump('imageFailures') }
        return
      }
      if (type === 'quality-change' && el.tagName === 'VIDEO') { bump('videoQualityChanges'); return }
      if (el.tagName === 'VIDEO') { mediaEvent(el, videoState(el), type, event); return }

    } catch { /* instrumentation must never affect the app */ }
  }
  const mutationObserver = new (win?.MutationObserver ?? MutationObserver)((records) => {
    if (!live) return
    for (const record of records) {
      try {
        if (record.type === 'attributes') {
          const el = record.target as Element; if (el.nodeType !== 1) continue
          if (record.attributeName === 'src') {
            if (el.tagName === 'IMG') observeImage(el as HTMLImageElement, true)
            else if (el.tagName === 'VIDEO') { resetVideo(el, videoState(el)); bump('videoSourceChanges') }
          } else if (record.attributeName === 'open' && el.matches('.media-viewer')) {
            if (el.hasAttribute('open')) openViewer(el); else closeViewer()
          } else if (record.attributeName === 'data-ready' && el.getAttribute('data-ready') === 'true') {
            if (el.matches('.media-stage')) { const dialog = el.closest('.media-viewer'); if (dialog) markReady(dialog) }
            if (el.matches('.private-thumbnail')) recordThumbnail(el)
          }
        } else {
          record.addedNodes.forEach(node => { if (node.nodeType === 1) scan(node as Element) })
          record.removedNodes.forEach(node => { if (viewer && (node === viewer.el || node.nodeType === 1 && (node as Element).contains(viewer.el))) closeViewer() })
        }
      } catch { /* ignore malformed mutations */ }
    }
  })
  mutationObserver.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'open', 'data-ready'] })
  for (const type of EVENTS) doc.addEventListener(type, onEvent, true)
  scan(doc)
  const perfObservers: { disconnect(): void }[] = []
  const PerfCtor = win?.PerformanceObserver ?? (typeof PerformanceObserver !== 'undefined' ? PerformanceObserver : null)
  if (PerfCtor) {
    const observeType = (type: string, fn: (entries: PerformanceEntryList) => void) => {
      try {
        const po = new PerfCtor(list => { if (live) try { fn(list.getEntries()) } catch { /* ignore */ } })
        try { po.observe({ type, buffered: true } as PerformanceObserverInit) } catch { po.observe({ entryTypes: [type] }) }
        perfObservers.push(po)
      } catch { /* unsupported entry type */ }
    }
    observeType('resource', entries => {
      for (const entry of entries) {
        const e = entry as PerformanceResourceTiming, i = e.initiatorType
        const kind = i === 'img' || i === 'image' ? 'image' : i === 'video' || i === 'audio' || i === 'media' ? 'video' : null
        if (!kind) continue
        const bytes = typeof e.transferSize === 'number' ? e.transferSize : 0
        const sample = { bytes, cached: typeof e.transferSize === 'number' && e.transferSize === 0, ttfb: e.responseStart > 0 ? Math.max(0, e.responseStart - e.startTime) : null, duration: Number.isFinite(e.duration) ? e.duration : null }
        resources.total.add(sample); resources[kind].add(sample)
      }
    })
    observeType('longtask', entries => { for (const entry of entries) { const d = (entry as PerformanceEntry).duration; if (Number.isFinite(d) && d > 0) { bump('longTasks'); timings.longTask.add(d) } } })
  }
  const snapshot = (): MediaMetricsSnapshot => {
    const t: Record<string, MetricSummary> = {}; for (const key of Object.keys(timings) as (keyof typeof timings)[]) t[key] = timings[key].summary()
    return { version: 1, enabled: true, uptimeMs: Math.max(0, now() - started), counters: { ...counts }, errors: { ...errors }, timings: t, resources: { total: resources.total.summary(), image: resources.image.summary(), video: resources.video.summary() } }
  }
  const reset = () => {
    for (const key of Object.keys(counts)) counts[key] = 0; for (const key of Object.keys(errors)) errors[key] = 0
    for (const key of Object.keys(timings) as (keyof typeof timings)[]) timings[key].reset()
    for (const key of Object.keys(resources) as (keyof typeof resources)[]) resources[key].reset(); lastClick = null
  }
  const api = { version: 1, snapshot, reset }, host = (doc.defaultView ?? (typeof globalThis !== 'undefined' ? globalThis : null)) as Record<string, unknown> | null
  if (options.exposeGlobal !== false && host) host[MEDIA_METRICS_GLOBAL] = api
  const current = { snapshot, reset }; activeRecorder = current
  return () => {
    if (!live) return
    live = false; mutationObserver.disconnect()
    for (const type of EVENTS) doc.removeEventListener(type, onEvent, true)
    for (const po of perfObservers) po.disconnect()
    if (viewer && !viewer.closed) { viewer.closed = true; bump('viewerCloses') }
    if (host && host[MEDIA_METRICS_GLOBAL] === api) delete host[MEDIA_METRICS_GLOBAL]
    if (activeRecorder === current) activeRecorder = null
  }
}
let activeRecorder: { snapshot: () => MediaMetricsSnapshot; reset: () => void } | null = null
export function getMediaMetricsSnapshot(): MediaMetricsSnapshot { return activeRecorder?.snapshot() ?? blankSnapshot() }
export function resetMediaMetrics() { activeRecorder?.reset() }
declare global { interface Window { __9driveMediaMetrics?: { version: number; snapshot(): MediaMetricsSnapshot; reset(): void } } }
