// WHY: ImageDecoder's per-frame VideoFrame durations make variable-duration frames seekable by presentation time.

export type AnimationFrame = { index: number; startMs: number; durationMs: number; source: ImageBitmap }
export type AnimationClip = { width: number; height: number; frames: AnimationFrame[]; durationMs: number }

const bytesPerMebibyte = 1_048_576
const maxImageMebibytes = 16
const maxAnimationBytes = maxImageMebibytes * bytesPerMebibyte
const maxAnimationFrames = 240
const maxAnimationDurationMs = 120_000
const maxAnimationDimension = 8192
const maxAnimationFramePixels = 16_000_000
const maxAnimationTotalPixels = 160_000_000
const defaultFrameDurationMs = 100
const microsecondsPerMillisecond = 1000

type AnimationWindow = {
  ImageDecoder?: typeof ImageDecoder
  fetch: typeof fetch
  createImageBitmap: typeof createImageBitmap
}

function animationWindow(): AnimationWindow | undefined {
  const view = typeof window === 'undefined' ? globalThis : window
  if (typeof view.fetch !== 'function' || typeof view.createImageBitmap !== 'function') return undefined
  return view
}

export function animationMimeType(mimeType: string): string | undefined {
  const mime = mimeType.toLowerCase()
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
  for (const frame of frames) frame.source.close()
}

type ClipBuilder = {
  decoder: ImageDecoder
  view: AnimationWindow
  isCancelled: () => boolean
  frames: AnimationFrame[]
  width: number
  height: number
  startMs: number
  totalPixels: number
}

function isUsableTrack(track: ImageTrack | null): track is ImageTrack {
  return track?.animated === true && track.frameCount >= 2 && track.frameCount <= maxAnimationFrames
}

function exceedsAnimationCaps(options: { builder: ClipBuilder; bitmap: ImageBitmap; durationMs: number }): boolean {
  const { builder, bitmap, durationMs } = options
  const pixels = bitmap.width * bitmap.height
  return (
    bitmap.width <= 0 ||
    bitmap.height <= 0 ||
    bitmap.width > maxAnimationDimension ||
    bitmap.height > maxAnimationDimension ||
    pixels > maxAnimationFramePixels ||
    builder.totalPixels + pixels > maxAnimationTotalPixels ||
    builder.startMs + durationMs > maxAnimationDurationMs ||
    (builder.width !== 0 && (bitmap.width !== builder.width || bitmap.height !== builder.height))
  )
}

function retainFrame(options: { builder: ClipBuilder; bitmap: ImageBitmap; durationMs: number }): boolean {
  const { builder, bitmap, durationMs } = options
  if (exceedsAnimationCaps(options)) return false
  builder.frames.push({ index: builder.frames.length, startMs: builder.startMs, durationMs, source: bitmap })
  builder.width = bitmap.width
  builder.height = bitmap.height
  builder.startMs += durationMs
  builder.totalPixels += bitmap.width * bitmap.height
  return true
}

async function decodeNextFrame(options: { builder: ClipBuilder; index: number }): Promise<boolean> {
  const { builder, index } = options
  const { image } = await builder.decoder.decode({ frameIndex: index, completeFramesOnly: true })
  try {
    const durationMs = frameDurationMs(image)
    const bitmap = await builder.view.createImageBitmap(image)
    if (!retainFrame({ builder, bitmap, durationMs })) bitmap.close()
    return builder.frames.length > index
  } finally {
    image.close()
  }
}

async function decodeAllFrames(options: { builder: ClipBuilder; frameCount: number }): Promise<boolean> {
  const { builder, frameCount } = options
  for (let index = 0; index < frameCount; index += 1) {
    if (builder.isCancelled() || !(await decodeNextFrame({ builder, index }))) return false
  }
  return true
}

async function buildAnimationClip(options: { decoder: ImageDecoder; view: AnimationWindow; isCancelled: () => boolean }) {
  const { decoder, view, isCancelled } = options
  await decoder.tracks.ready
  const track = decoder.tracks.selectedTrack
  if (isCancelled() || !isUsableTrack(track)) return undefined
  const builder: ClipBuilder = { decoder, view, isCancelled, frames: [], width: 0, height: 0, startMs: 0, totalPixels: 0 }
  let complete = false
  try {
    complete = await decodeAllFrames({ builder, frameCount: track.frameCount }) && !isCancelled()
    if (!complete) return undefined
    return { width: builder.width, height: builder.height, frames: builder.frames, durationMs: builder.startMs }
  } finally {
    if (!complete) releaseAnimationFrames(builder.frames)
  }
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  return reader.cancel().then(
    () => undefined,
    () => undefined,
  )
}

type BoundedChunks = { chunks: Uint8Array[]; total: number; overflow: boolean }

async function collectChunks(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<BoundedChunks> {
  const chunks: Uint8Array[] = []
  let total = 0
  let overflow = false
  let result = await reader.read()
  while (!result.done) {
    total += result.value.byteLength
    if (total > maxAnimationBytes) {
      overflow = true
      break
    }
    chunks.push(result.value)
    result = await reader.read()
  }
  return { chunks, total, overflow }
}

function joinChunks(options: BoundedChunks): ArrayBuffer {
  const bytes = new Uint8Array(options.total)
  let offset = 0
  for (const chunk of options.chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes.buffer
}

async function readStreamedBytes(response: Response): Promise<ArrayBuffer | undefined> {
  const body = response.body
  if (body === null) return undefined
  const reader = body.getReader()
  let collected: BoundedChunks
  try {
    collected = await collectChunks(reader)
  } catch {
    await cancelReader(reader)
    return undefined
  }
  if (collected.overflow) {
    await cancelReader(reader)
    return undefined
  }
  reader.releaseLock()
  return joinChunks(collected)
}

async function readBoundedBytes(response: Response): Promise<ArrayBuffer | undefined> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > maxAnimationBytes) {
    await response.body?.cancel()
    return undefined
  }
  if (response.body === null) {
    const data = await response.arrayBuffer()
    return data.byteLength > 0 && data.byteLength <= maxAnimationBytes ? data : undefined
  }
  // WHY: Counting streamed chunks keeps the byte cap without relying on Content-Length.
  return await readStreamedBytes(response)
}

type AnimationRequest = { src: string; mimeType: string; signal?: AbortSignal }

function isAborted(request: AnimationRequest): boolean {
  return request.signal?.aborted ?? false
}

type AnimationSource = { view: AnimationWindow; Decoder: typeof ImageDecoder; mime: string }

function animationSource(request: AnimationRequest): AnimationSource | undefined {
  const mime = animationMimeType(request.mimeType)
  const view = animationWindow()
  const Decoder = view?.ImageDecoder
  if (mime === undefined || view === undefined || Decoder === undefined || isAborted(request)) return undefined
  return { view, Decoder, mime }
}

async function fetchAnimationData(options: { source: AnimationSource; request: AnimationRequest }): Promise<ArrayBuffer | undefined> {
  const { source, request } = options
  if (!(await isSupportedAnimation(source.mime, source.view)) || isAborted(request)) return undefined
  const response = await source.view.fetch(request.src, { signal: request.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
  if (!response.ok) return undefined
  const data = await readBoundedBytes(response)
  return data === undefined || isAborted(request) ? undefined : data
}

async function decodeAnimationData(options: { source: AnimationSource; request: AnimationRequest; data: ArrayBuffer }) {
  const { source, request, data } = options
  const decoder = new source.Decoder({ data, type: source.mime, preferAnimation: true })
  try {
    return await buildAnimationClip({ decoder, view: source.view, isCancelled: () => isAborted(request) })
  } finally {
    decoder.close()
  }
}

export async function loadAnimationClip(request: AnimationRequest): Promise<AnimationClip | undefined> {
  const source = animationSource(request)
  if (source === undefined) return undefined
  try {
    const data = await fetchAnimationData({ source, request })
    if (data === undefined) return undefined
    return await decodeAnimationData({ source, request, data })
  } catch {
    return undefined
  }
}

export function animationFrameAt(clip: AnimationClip, timeMs: number): AnimationFrame | undefined {
  if (clip.durationMs <= 0 || clip.frames.length === 0) return undefined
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
