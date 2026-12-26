export const VIEWER = '.media-viewer'
export const STAGE = '.media-stage'
export const THUMBNAIL = '.private-thumbnail'
export const READY_ATTRIBUTE = 'data-ready'
const CLICK_ASSOCIATION_MS = 5000
const MEDIA_ERR_DECODE = 3
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4
const mediaErrors = new Map([[1, 'mediaAborted'], [2, 'mediaNetwork'], [MEDIA_ERR_DECODE, 'mediaDecode'], [MEDIA_ERR_SRC_NOT_SUPPORTED, 'mediaUnsupported']])

type Clock = { now: () => number; bump: (key: string) => void; measure: (key: string, value: number) => void }
export type PaintClock = Clock & { isLive: () => boolean; afterPaint: (fn: () => void) => void }

export function trackViewers({ now, bump, measure, afterPaint }: PaintClock) {
  let viewer: { el: Element; start: number; painted: boolean; ready: boolean } | null = null
  let lastClick: number | null = null
  const close = () => {
    if (viewer) bump('viewerCloses')
    viewer = null
  }
  const ready = (el: Element) => {
    if (viewer?.el !== el || viewer.ready) return
    viewer.ready = true
    measure('viewerReady', now() - viewer.start)
  }
  const open = (el: Element) => {
    if (viewer?.el === el) return
    close()
    const opened = now()
    const start = lastClick !== null && opened - lastClick >= 0 && opened - lastClick <= CLICK_ASSOCIATION_MS ? lastClick : opened
    lastClick = null
    viewer = { el, start, painted: false, ready: false }
    bump('viewerOpens')
    measure('viewerOpen', opened - start)
    afterPaint(() => {
      if (viewer?.el !== el || viewer.painted) return
      viewer.painted = true
      measure('viewerPaint', now() - start)
    })
    if (el.querySelector(`${STAGE}[${READY_ATTRIBUTE}="true"]`)) ready(el)
  }
  return {
    close, open, ready,
    isCurrent: (el: Element) => viewer?.el === el,
    click: (el: Element) => { if (!el.closest(VIEWER)) lastClick = now() },
    reset: () => { lastClick = null },
    removed: (node: Node) => { if (viewer && (node === viewer.el || node.nodeType === 1 && (node as Element).contains(viewer.el))) close() },
  }
}

type ImageState = { start: number; loaded: boolean; failed: boolean; thumb: boolean; thumbPainted: boolean }

export function trackImages({ now, bump, measure, isLive, afterPaint }: PaintClock) {
  const images = new WeakMap<HTMLImageElement, ImageState>()
  const loaded = (img: HTMLImageElement, state: ImageState) => {
    if (!isLive() || state.loaded || state.failed) return
    state.loaded = true
    bump('imageLoads')
    measure('imageLoad', now() - state.start)
    if (state.thumb) return
    const paint = () => afterPaint(() => { bump('imagePaints'); measure('imagePaint', now() - state.start) })
    if (typeof img.decode !== 'function') { paint(); return }
    const start = now()
    void img.decode().then(() => {
      if (!isLive()) return
      bump('imageDecodes')
      measure('imageDecode', now() - start)
      paint()
    }, () => undefined)
  }
  const observe = (img: HTMLImageElement, sourceChanged = false) => {
    const existing = images.get(img)
    if (existing && !sourceChanged) return existing
    const state = { start: now(), loaded: false, failed: false, thumb: !!img.closest(THUMBNAIL), thumbPainted: false }
    images.set(img, state)
    if (img.complete && img.naturalWidth > 0) loaded(img, state)
    return state
  }
  return {
    observe,
    event(img: HTMLImageElement, type: string) {
      if (type !== 'load' && type !== 'error') return
      const state = observe(img)
      if (type === 'load') loaded(img, state)
      else if (!state.failed) { state.failed = true; bump('imageFailures') }
    },
    thumbnail(el: Element) {
      const img = el.querySelector('img')
      if (!img) return
      const state = observe(img)
      if (state.thumbPainted) return
      state.thumbPainted = true
      bump('thumbnailPaints')
      measure('thumbnailPaint', now() - state.start)
    },
  }
}

type VideoState = { start: number; meta: boolean; presented: boolean; first: boolean; playStart: number | null; seekStart: number | null; stallStart: number | null; frameHandle: number | null; failed: boolean }
type VideoEvent = { video: HTMLVideoElement; state: VideoState; at: number; event: Event }
export type VideoClock = Clock & { isLive: () => boolean; error: (key: string) => void }

function initialVideoState(start: number): VideoState {
  return { start, meta: false, presented: false, first: false, playStart: null, seekStart: null, stallStart: null, frameHandle: null, failed: false }
}

function trackPresentation({ now, bump, measure, isLive }: VideoClock) {
  const finishSeek = (state: VideoState, at: number) => {
    if (state.seekStart === null) return
    measure('videoSeek', at - state.seekStart)
    state.seekStart = null
  }
  const presented = (state: VideoState) => {
    if (state.failed) return
    const at = now()
    if (!state.first) {
      state.first = true
      bump('videoFirstFrames')
      measure('videoFirstFrame', at - (state.playStart ?? state.start))
    }
    if (state.playStart !== null) {
      measure('videoPlayStart', at - state.playStart)
      state.playStart = null
    }
    finishSeek(state, at)
    state.presented = true
  }
  const watchFrame = (video: HTMLVideoElement, state: VideoState) => {
    if (typeof video.requestVideoFrameCallback !== 'function' || state.frameHandle !== null) return
    const handle = video.requestVideoFrameCallback(() => {
      if (!isLive() || state.frameHandle !== handle) return
      state.frameHandle = null
      presented(state)
    })
    state.frameHandle = handle
  }
  return { finishSeek, presented, watchFrame }
}

function videoEvents(clock: VideoClock) {
  const { bump, measure, error } = clock
  const { watchFrame, presented, finishSeek } = trackPresentation(clock)
  const stall = ({ state, at }: VideoEvent) => {
    if (!state.presented || state.seekStart !== null || state.stallStart !== null) return
    state.stallStart = at
    bump('videoStalls')
  }
  const stop = ({ state }: VideoEvent) => { state.playStart = null; state.stallStart = null }
  return new Map<string, (input: VideoEvent) => void>(Object.entries({
    loadedmetadata({ state, at }: VideoEvent) {
      if (state.meta) return
      state.meta = true
      bump('videoMetadata')
      measure('videoMetadata', at - state.start)
    },
    play({ video, state, at }: VideoEvent) { bump('videoPlays'); state.playStart = at; watchFrame(video, state) },
    playing({ video, state, at }: VideoEvent) {
      if (state.stallStart !== null) { measure('videoStall', at - state.stallStart); state.stallStart = null }
      // WHY: A playing event is the fallback only when actual frame presentation is unavailable.
      if (typeof video.requestVideoFrameCallback !== 'function') presented(state)
      else if (!state.presented || state.playStart !== null || state.seekStart !== null) watchFrame(video, state)
    },
    waiting: stall,
    stalled: stall,
    seeking({ video, state, at }: VideoEvent) {
      state.stallStart = null
      if (state.seekStart !== null) return
      state.seekStart = at
      bump('videoSeeks')
      watchFrame(video, state)
    },
    seeked({ video, state, at }: VideoEvent) {
      if (typeof video.requestVideoFrameCallback === 'function') watchFrame(video, state)
      else finishSeek(state, at)
    },
    pause: stop,
    ended: stop,
    error({ video, state, event }: VideoEvent) {
      if (state.failed) return
      state.failed = true
      bump('videoErrors')
      const detail = (event as Event & { detail?: { code?: number } }).detail
      error(mediaErrors.get(video.error?.code ?? detail?.code ?? 0) ?? 'mediaOther')
    },
  }))
}

export function trackVideos(clock: VideoClock) {
  const videos = new WeakMap<HTMLVideoElement, VideoState>()
  const handlers = videoEvents(clock)
  const observe = (video: HTMLVideoElement) => {
    const existing = videos.get(video)
    if (existing) return existing
    const state = initialVideoState(clock.now())
    videos.set(video, state)
    clock.bump('videoElements')
    return state
  }
  return {
    observe,
    sourceChanged(video: HTMLVideoElement) {
      const state = observe(video)
      if (state.frameHandle !== null && typeof video.cancelVideoFrameCallback === 'function') video.cancelVideoFrameCallback(state.frameHandle)
      // WHY: Keep the state identity so old frame callbacks see their handle invalidated.
      Object.assign(state, initialVideoState(clock.now()))
      clock.bump('videoSourceChanges')
    },
    event(video: HTMLVideoElement, event: Event) {
      if (event.type === 'quality-change') { clock.bump('videoQualityChanges'); return }
      const state = observe(video)
      const at = clock.now()
      handlers.get(event.type)?.({ video, state, at, event })
    },
  }
}
