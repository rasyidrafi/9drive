// WHY: ImageDecoder's per-frame VideoFrame durations make variable-duration frames seekable by presentation time.

export type AnimationFrame = { index: number; startMs: number; durationMs: number; source?: VideoFrame | ImageBitmap }
export type AnimationClip = { complete: boolean; width: number; height: number; frames: AnimationFrame[]; decodedMs: number; decodeFrame?: (index: number) => Promise<VideoFrame>; close?: () => void }

const bytesPerMebibyte = 1_048_576
const maxImageMebibytes = 16
const maxAnimationBytes = maxImageMebibytes * bytesPerMebibyte
const maxAnimationFrames = 240
const maxTimelineFrames = 10_000
const maxAnimationDurationMs = 120_000
const maxAnimationDimension = 8192
const maxAnimationFramePixels = 16_000_000
const maxAnimationTotalPixels = 160_000_000
const defaultFrameDurationMs = 100
const microsecondsPerMillisecond = 1000

type AnimationWindow = {
  ImageDecoder?: typeof ImageDecoder
  fetch: typeof fetch
}

function animationWindow(): AnimationWindow | undefined {
  const view = typeof window === 'undefined' ? globalThis : window
  if (typeof view.fetch !== 'function') return undefined
  return view
}

export function animationMimeType(mimeType: string): string | undefined {
  const mime = mimeType.split(';', 1)[0].trim().toLowerCase()
  return mime === 'image/gif' || mime === 'image/webp' ? mime : undefined
}

export async function isSupportedAnimation(
  mimeType: string,
  view: AnimationWindow | undefined = animationWindow(),
): Promise<boolean> {
  const mime = animationMimeType(mimeType)
  if (mime === undefined || view?.ImageDecoder === undefined) return false
  try {
    return await view.ImageDecoder.isTypeSupported(mime)
  } catch {
    return false
  }
}

function frameDurationMs(frame: VideoFrame): number {
  const duration = frame.duration
  // WHY: A zero GIF/WebP delay means unspecified; browsers and the server extractor present it for 100 ms.
  if (duration === null || !Number.isFinite(duration) || duration <= 0) return defaultFrameDurationMs
  return Math.max(1, Math.round(duration / microsecondsPerMillisecond))
}

export function releaseAnimationFrames(frames: readonly AnimationFrame[]) {
  for (const frame of frames) frame.source?.close()
}

type AnimationRequest = {
  src: string
  mimeType: string
  delaysMs?: number[]
  signal?: AbortSignal
  onProgress?: (clip: AnimationClip) => void
}

function canRetainFrame(clip: AnimationClip, frame: AnimationFrame & { source: VideoFrame }) {
  const { displayWidth: width, displayHeight: height } = frame.source
  const pixels = width * height
  return width > 0 && height > 0 && width <= maxAnimationDimension && height <= maxAnimationDimension &&
    pixels <= maxAnimationFramePixels && pixels * (frame.index + 1) <= maxAnimationTotalPixels &&
    frame.startMs + frame.durationMs <= maxAnimationDurationMs &&
    (!frame.index || (clip.width === width && clip.height === height))
}

function decodedDuration(image: VideoFrame, delay: number | undefined) {
  const hasNativeDuration = image.duration !== null && Number.isFinite(image.duration) && image.duration > 0
  if (!hasNativeDuration && typeof delay === 'number' && Number.isSafeInteger(delay) && delay > 0) return delay
  return frameDurationMs(image)
}

function validateFrame(clip: AnimationClip, frame: AnimationFrame & { source: VideoFrame }) {
  const { source: image, index } = frame
  const width = image.displayWidth, height = image.displayHeight
  if (!width || !height || width > maxAnimationDimension || height > maxAnimationDimension || width * height > maxAnimationFramePixels || frame.startMs + frame.durationMs > maxAnimationDurationMs || (index > 0 && (width !== clip.width || height !== clip.height))) {
    image.close()
    throw new RangeError('Animation exceeds playback limits')
  }
}

async function appendFrame(decoder: ImageDecoder, state: DecodeState) {
  const { clip, request } = state
  const index = clip.frames.length
  const { image } = await decoder.decode({ frameIndex: index, completeFramesOnly: true })
  const frame = { index, startMs: clip.decodedMs, durationMs: decodedDuration(image, request.delaysMs?.at(index)), source: image }
  validateFrame(clip, frame)
  if (!state.onDemand && (index >= maxAnimationFrames || !canRetainFrame(clip, frame))) {
    state.onDemand = true
    releaseAnimationFrames(clip.frames)
    for (const previous of clip.frames) previous.source = undefined
    request.onProgress?.({ ...clip, frames: [] })
  }
  clip.width = image.displayWidth
  clip.height = image.displayHeight
  clip.decodedMs += frame.durationMs
  if (state.onDemand) {
    image.close()
    clip.frames.push({ ...frame, source: undefined })
  } else clip.frames.push(frame)
}

function checkCancellation(request: AnimationRequest) {
  request.signal?.throwIfAborted()
}

const progressIntervalMs = 100

type DecodeState = { clip: AnimationClip; track: ImageTrack; request: AnimationRequest; onDemand: boolean }

async function readNextFrame(decoder: ImageDecoder, state: DecodeState) {
  const { clip, track } = state
  try {
    await appendFrame(decoder, state)
    return true
  } catch (error) {
    if (error instanceof RangeError && decoder.complete && clip.frames.length === track.frameCount) return false
    throw error
  }
}

function hasNextFrame(decoder: ImageDecoder, options: DecodeState) {
  options.track = decoder.tracks.selectedTrack ?? options.track
  return !decoder.complete || options.clip.frames.length < options.track.frameCount
}

async function readFrames(decoder: ImageDecoder, options: DecodeState) {
  const { clip, request } = options
  let lastUpdate = 0
  // WHY: While streaming, decode waits for the next frame. EOF may arrive during that wait.
  while (hasNextFrame(decoder, options)) {
    checkCancellation(request)
    if (options.track.frameCount > maxTimelineFrames || clip.frames.length === maxTimelineFrames) return
    if (!(await readNextFrame(decoder, options))) return
    checkCancellation(request)
    const now = performance.now()
    if (!options.onDemand && (clip.frames.length <= 2 || now - lastUpdate >= progressIntervalMs)) {
      request.onProgress?.({ ...clip, frames: clip.frames.slice() })
      lastUpdate = now
    }
  }
}

async function selectedAnimationTrack(decoder: ImageDecoder) {
  await decoder.tracks.ready
  let track = decoder.tracks.selectedTrack
  if (!track) return undefined
  if (!track.animated) {
    await decoder.completed
    track = decoder.tracks.selectedTrack
  }
  if (!track?.animated || track.frameCount > maxTimelineFrames) return undefined
  return track
}

async function decodeFrames(decoder: ImageDecoder, request: AnimationRequest) {
  const clip: AnimationClip = { complete: false, width: 0, height: 0, frames: [], decodedMs: 0 }
  try {
    const track = await selectedAnimationTrack(decoder)
    if (!track) return undefined
    const state: DecodeState = { clip, track, request, onDemand: track.frameCount > maxAnimationFrames }
    await readFrames(decoder, state)
    await decoder.completed
    checkCancellation(request)
    const finalTrack = decoder.tracks.selectedTrack
    if (!finalTrack?.animated || clip.frames.length < 2 || clip.frames.length !== finalTrack.frameCount) return undefined
    clip.complete = true
    if (state.onDemand) {
      clip.decodeFrame = async index => (await decoder.decode({ frameIndex: index, completeFramesOnly: true })).image
      clip.close = () => decoder.close()
    }
    return clip
  } finally {
    if (!clip.complete) releaseAnimationFrames(clip.frames)
  }
}

async function boundedSource(response: Response) {
  if (!response.ok || Number(response.headers.get('content-length')) > maxAnimationBytes) {
    await response.body?.cancel()
    return undefined
  }
  if (!response.body) {
    const data = await response.arrayBuffer()
    return data.byteLength > 0 && data.byteLength <= maxAnimationBytes ? data : undefined
  }
  let total = 0
  return response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength
      if (total > maxAnimationBytes) throw new RangeError('Animation exceeds byte limit')
      controller.enqueue(chunk)
    },
  }))
}

async function readDecoder(decoder: ImageDecoder, request: AnimationRequest) {
  const stop = () => decoder.close()
  request.signal?.addEventListener('abort', stop, { once: true })
  // WHY: Closing an incomplete decoder rejects completed, including on static-image fallback.
  void decoder.completed.catch(() => undefined)
  let clip: AnimationClip | undefined
  try {
    clip = await decodeFrames(decoder, request)
    return clip
  } finally {
    request.signal?.removeEventListener('abort', stop)
    if (!clip?.decodeFrame) decoder.close()
  }
}

export async function loadAnimationClip(request: AnimationRequest): Promise<AnimationClip | undefined> {
  const view = animationWindow()
  const type = animationMimeType(request.mimeType)
  if (type === undefined) return undefined
  try {
    if (!view?.ImageDecoder || !(await isSupportedAnimation(type, view))) {
      const { loadPortableAnimation } = await import('./animation-portable')
      return await loadPortableAnimation(request)
    }
    checkCancellation(request)
    const response = await view.fetch(request.src, { signal: request.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
    const data = await boundedSource(response)
    if (!data) return undefined
    checkCancellation(request)
    const decoder = new view.ImageDecoder({ data, type, preferAnimation: true })
    return await readDecoder(decoder, request)
  } catch {
    return undefined
  }
}

export function animationDurationMs(delaysMs?: number[]) {
  if (!Array.isArray(delaysMs) || delaysMs.length < 2 || delaysMs.length > maxAnimationFrames) return 0
  if (!delaysMs.every(delay => Number.isSafeInteger(delay) && delay > 0)) return 0
  const total = delaysMs.reduce((sum, delay) => sum + delay, 0)
  return total <= maxAnimationDurationMs ? total : 0
}

export function animationFrameAt(clip: AnimationClip, timeMs: number): AnimationFrame | undefined {
  if (clip.decodedMs <= 0 || clip.frames.length === 0) return undefined
  let current = clip.frames[0]
  for (const frame of clip.frames) {
    if (frame.startMs > timeMs) break
    current = frame
  }
  return current
}

export function animationFrameStart(clip: AnimationClip, position: number): number | undefined {
  const clamped = Math.max(0, Math.min(position, clip.frames.length - 1))
  return clip.frames.at(clamped)?.startMs
}
