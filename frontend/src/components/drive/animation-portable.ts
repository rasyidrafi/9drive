import type { AnimationClip } from './animation-decode'
import { invalid, LIMIT, type PortableAnimation, type PortableFrame } from './animation-portable-binary'
import { parsePortableGif } from './animation-portable-gif'
import { parsePortableWebp } from './animation-portable-webp'

type Request = { src: string; mimeType: string; signal?: AbortSignal; delaysMs?: number[] }
type RenderState = { context: CanvasRenderingContext2D; animation: PortableAnimation; clip: AnimationClip; signal?: AbortSignal }
const DISPOSAL = { background: 2, previous: 3 }
const BUFFER = { initial: 4096, growth: 2 }

class SourceBuffer {
  private bytes = new Uint8Array(0)
  private length = 0
  append(chunk: Uint8Array) {
    const length = this.length + chunk.length
    if (length > LIMIT.bytes) invalid()
    if (length > this.bytes.length) {
      const capacity = Math.min(LIMIT.bytes, Math.max(length, this.bytes.length * BUFFER.growth, BUFFER.initial))
      const next = new Uint8Array(capacity)
      next.set(this.bytes.subarray(0, this.length))
      this.bytes = next
    }
    this.bytes.set(chunk, this.length)
    this.length = length
  }
  result() { return this.bytes.subarray(0, this.length) }
}
async function collectSource(reader: ReadableStreamDefaultReader<Uint8Array>, signal?: AbortSignal) {
  const buffer = new SourceBuffer()
  for (;;) {
    signal?.throwIfAborted()
    const { value, done } = await reader.read()
    signal?.throwIfAborted()
    if (done) return buffer.result()
    buffer.append(value)
  }
}
async function readSource(response: Response, signal?: AbortSignal) {
  if (!response.ok || Number(response.headers.get('content-length')) > LIMIT.bytes || !response.body) {
    await response.body?.cancel(); return undefined
  }
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  try { return await collectSource(reader, signal) }
  finally {
    signal?.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
function frameDelays(animation: PortableAnimation, supplied?: number[]) {
  const delays = supplied?.length === animation.frames.length ? supplied : animation.frames.map(frame => frame.delay)
  if (delays.some(delay => !Number.isSafeInteger(delay) || delay <= 0)) return undefined
  if (delays.reduce((total, delay) => total + delay, 0) > LIMIT.duration) return undefined
  return delays
}
function clearFrame(state: RenderState, frame: PortableFrame) {
  const { context, animation } = state
  context.clearRect(frame.left, frame.top, frame.width, frame.height)
  const background = animation.background ?? frame.background
  if (background !== undefined) {
    context.fillStyle = background
    context.fillRect(frame.left, frame.top, frame.width, frame.height)
  }
}
function checkSnapshotAbort(signal: AbortSignal | undefined, snapshot: ImageBitmap) {
  if (signal?.aborted) { snapshot.close(); signal.throwIfAborted() }
}
async function appendFrame(state: RenderState, { frame, durationMs }: { frame: PortableFrame; durationMs: number }) {
  state.signal?.throwIfAborted()
  const image = await createImageBitmap(new Blob([frame.bytes], { type: frame.type }))
  try {
    state.signal?.throwIfAborted()
    if (image.width !== frame.width || image.height !== frame.height) invalid()
    const { context, clip } = state
    const previous = frame.disposal === DISPOSAL.previous ? context.getImageData(frame.left, frame.top, frame.width, frame.height) : undefined
    if (!frame.blend) context.clearRect(frame.left, frame.top, frame.width, frame.height)
    context.drawImage(image, frame.left, frame.top)
    const snapshot = await createImageBitmap(context.canvas)
    checkSnapshotAbort(state.signal, snapshot)
    clip.frames.push({ index: clip.frames.length, startMs: clip.decodedMs, durationMs, source: snapshot })
    clip.decodedMs += durationMs
    if (frame.disposal === DISPOSAL.background) clearFrame(state, frame)
    else if (previous) context.putImageData(previous, frame.left, frame.top)
  } finally { image.close() }
}
function createContext(animation: PortableAnimation) {
  const canvas = document.createElement('canvas')
  canvas.width = animation.width; canvas.height = animation.height
  const context = canvas.getContext('2d')
  if (!context) return undefined
  const background = animation.background ?? animation.frames[0]?.background
  if (background !== undefined) { context.fillStyle = background; context.fillRect(0, 0, canvas.width, canvas.height) }
  return context
}
async function renderAnimation(animation: PortableAnimation, request: Request) {
  const delays = frameDelays(animation, request.delaysMs)
  if (animation.frames.length < 2 || !delays) return undefined
  const context = createContext(animation)
  if (!context) return undefined
  const clip: AnimationClip = { complete: false, width: animation.width, height: animation.height, frames: [], decodedMs: 0 }
  const state: RenderState = { context, animation, clip, signal: request.signal }
  try {
    for (const [index, frame] of animation.frames.entries()) {
      const durationMs = delays.at(index)
      if (durationMs === undefined) invalid()
      await appendFrame(state, { frame, durationMs })
    }
    clip.complete = true
    return clip
  } finally {
    if (!clip.complete) for (const frame of clip.frames) frame.source?.close()
  }
}
export async function loadPortableAnimation(request: Request): Promise<AnimationClip | undefined> {
  const type = request.mimeType.split(';', 1)[0].trim().toLowerCase()
  if ((type !== 'image/gif' && type !== 'image/webp') || typeof createImageBitmap !== 'function' || typeof document === 'undefined') return undefined
  try {
    request.signal?.throwIfAborted()
    const response = await fetch(request.src, { signal: request.signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
    const data = await readSource(response, request.signal)
    if (!data) return undefined
    request.signal?.throwIfAborted()
    const animation = type === 'image/gif' ? parsePortableGif(data) : parsePortableWebp(data)
    return await renderAnimation(animation, request)
  } catch { return undefined }
}
