import { lstat, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import sharp from 'sharp'
import { maxEdge, maxResultBytes } from '../media/profile.js'
import { animationFrameAt } from '../media-frames/animation.js'
import { maxImageBytes } from '../media-frames/timeline.js'
import { inspectVideo, runVideoTool, streamIndex, videoInputOptions, type Source } from './video-source.js'

const posterEdge = 1280
const FRAME_TIMEOUT_MS = 30_000
const MAX_FRAME_BYTES = 6_291_456

const MS_PER_SECOND = 1000
const SEEK_PRECISION = 6

type FrameRequest = {
  timestampMs: number
  signal: AbortSignal
  mimeType: string
}

async function extractFrame(path: string, { timestampMs, signal, source }: Pick<FrameRequest, 'timestampMs' | 'signal'> & { source: Source }) {
  // WHY: Input -ss alone selects the first frame after an in-between timestamp.
  // WHY: Scale before reversing the short lead-in to avoid buffering full camera frames.
  const lead = Math.min(timestampMs, Math.ceil(2 * MS_PER_SECOND / source.fps), MS_PER_SECOND)
  const sar = 'if(gt(sar,0),sar,1)'
  const factor = `min(1,${posterEdge}/max(iw*${sar},ih))`
  const scale = `scale=w='max(2,trunc(iw*${sar}*${factor}/2)*2)':h='max(2,trunc(ih*${factor}/2)*2)',setsar=1`
  const filter = `trim=end=${(lead + 1) / MS_PER_SECOND},${scale},reverse`
  const { code, output } = await runVideoTool('ffmpeg', { args: [
    '-nostdin', '-v', 'error', '-filter_threads', '1', '-ss', ((timestampMs - lead) / MS_PER_SECOND).toFixed(SEEK_PRECISION),
    ...videoInputOptions(path), '-map', `0:${streamIndex(source.video)}`, '-an', '-sn', '-dn', '-vf', filter,
    '-frames:v', '1', '-map_metadata', '-1', '-threads:v', '1', '-pix_fmt', 'rgb24', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1',
  ], signal, timeout: FRAME_TIMEOUT_MS, maxOutput: MAX_FRAME_BYTES })
  if (code !== 0 || !output.length) throw new Error('manual frame extraction failed')
  return output
}

type AnimatedMime = 'image/gif' | 'image/webp'
type AnimatedRequest = FrameRequest & { mimeType: AnimatedMime; size: number }

async function renderAnimated(path: string, { timestampMs, signal, mimeType, size }: AnimatedRequest) {
  if (size > maxImageBytes) throw new Error('animated input too large')
  const bytes = await readFile(path, { signal })
  signal.throwIfAborted()
  if (bytes.length !== size) throw new Error('invalid animated input')
  const frame = await animationFrameAt(bytes, { timestampMs, signal, mime: mimeType, edge: posterEdge })
  signal.throwIfAborted()
  return sharp(frame.rgba, { raw: { width: frame.width, height: frame.height, channels: 4 },
    limitInputPixels: posterEdge ** 2 })
}

async function encodeFrame(image: sharp.Sharp, signal: AbortSignal) {
  const [thumbnail, poster] = await Promise.all([
    image.clone().resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 75 }).toBuffer(),
    image.webp({ quality: 80 }).toBuffer(),
  ])
  signal.throwIfAborted()
  if (thumbnail.length > maxResultBytes) throw new Error('manual thumbnail too large')
  return { thumbnail, poster }
}

type ManualFrameJob = { path: string; size: number; request: FrameRequest }

async function decodeFrame({ path, size, request }: ManualFrameJob) {
  const mimeType = request.mimeType.toLowerCase()
  if (mimeType === 'image/gif' || mimeType === 'image/webp') {
    return await renderAnimated(path, { ...request, mimeType, size })
  }
  if (!mimeType.startsWith('video/')) throw new Error('unsupported manual frame type')
  const { timestampMs, signal } = request
  const source = await inspectVideo(path, { size, signal })
  if (timestampMs >= source.duration * MS_PER_SECOND) throw new Error('timestamp beyond video duration')
  const output = await extractFrame(path, { timestampMs, signal, source })
  signal.throwIfAborted()
  return sharp(output, { limitInputPixels: posterEdge ** 2 })
}

// DESIGN: Derive both WebPs from the same displayed frame.
export async function renderManualFrame(input: string, request: FrameRequest) {
  const { timestampMs, signal } = request
  try {
    signal.throwIfAborted()
    if (!Number.isFinite(timestampMs) || timestampMs < 0) throw new Error('invalid timestamp')
    const path = resolve(input)
    const info = await lstat(path).catch(() => null)
    if (!info?.isFile() || info.size <= 0) throw new Error('invalid video input')
    const image = await decodeFrame({ path, size: info.size, request })
    return await encodeFrame(image, signal)
  } catch (error) {
    if (signal.aborted) throw new DOMException('Manual frame extraction aborted', 'AbortError')
    throw error
  }
}
