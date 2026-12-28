import { maxImageBytes } from '../media-frames/timeline.js'
import { imageFormats, maxEdge, maxResultBytes, profileVersion, supportedFormats, videoFormats } from '../media/profile.js'
import sharp from 'sharp'
import { sampleAnimation, sampleVideo, type Frame, type ReadRange } from '../media-frames/sample.js'
import { rankFrames } from '../media-frames/frame-score.js'
import { decodeFirstFramePng, MAX_INPUT_PIXELS } from '../media-frames/still.js'
import { imageDimensions } from '../media-frames/image-dimensions.js'
import type { MediaDimensions } from '../media-frames/dimensions.js'
import { recordRender } from './metrics.js'
import { MediaWorkerError, type MediaClaim } from './types.js'

const images = new Set<string>(imageFormats)
const heicImages = new Set(['image/heic', 'image/heif'])
const videos = new Set<string>(videoFormats)
const RENDER_DEADLINE_MS = 45_000

export const MEDIA_FORMATS = [...supportedFormats]

// WHY: The declared MIME type is untrusted; disallow SVG and every path/network loader.
sharp.cache(false)
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({ operation: [
  'VipsForeignLoadJpegBuffer', 'VipsForeignLoadPngBuffer', 'VipsForeignLoadWebpBuffer',
  'VipsForeignLoadNsgifBuffer', 'VipsForeignLoadHeifBuffer',
] })

function sourceSize(size: string): number {
  if (!/^[0-9]{1,16}$/.test(size)) throw new MediaWorkerError('INVALID_JOB')
  const total = Number(size)
  if (!Number.isSafeInteger(total) || total <= 0) throw new MediaWorkerError('INVALID_JOB')
  return total
}

type Source = { kind: 'image' | 'video'; mime: string; total: number }
type SourceReader = { read: ReadRange; signal: AbortSignal; onDimensions?: (dimensions: MediaDimensions) => void }

async function readImage(total: number, { read, signal }: SourceReader) {
  const bytes = await read({ start: 0, end: total - 1, total, signal })
  if (bytes.length !== total) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  return bytes
}

function candidateImage({ rgba, width, height }: Frame) {
  return sharp(rgba, { raw: { width, height, channels: 4 } })
}

function describeSource(job: MediaClaim): Source {
  if (job.profileVersion !== profileVersion) throw new MediaWorkerError('UNSUPPORTED_PROFILE')
  const mime = job.mimeType.toLowerCase()
  const image = job.task === 'image.thumbnail' && images.has(mime)
  const video = job.task === 'video.thumbnail' && videos.has(mime)
  if (!image && !video) throw new MediaWorkerError('UNSUPPORTED_MEDIA')
  const total = sourceSize(job.sizeBytes)
  if (image && total > maxImageBytes) throw new MediaWorkerError('INPUT_TOO_LARGE')
  return { kind: video ? 'video' : 'image', mime, total }
}

async function readSource({ kind, mime, total }: Source, reader: SourceReader): Promise<Frame[] | Buffer> {
  const { read, signal, onDimensions } = reader
  signal.throwIfAborted()
  if (kind === 'video') {
    const frames = await sampleVideo({ total, read, signal, onDimensions })
    if (!frames.length) throw new MediaWorkerError('RENDER_FAILED')
    return frames
  }
  const input = await readImage(total, reader)
  if (onDimensions) {
    const dimensions = await imageDimensions(input)
    if (dimensions) onDimensions(dimensions)
  }
  signal.throwIfAborted()
  if (heicImages.has(mime)) return await decodeFirstFramePng({ input, signal })
  const frames = mime === 'image/jpeg' ? [] : await sampleAnimation({ input, mime, signal })
  return frames.length ? frames : input
}

async function encodePoster(source: Frame[] | Buffer, signal: AbortSignal) {
  const poster = Buffer.isBuffer(source)
    ? sharp(source, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 }).autoOrient()
    : candidateImage(rankFrames(source)[0].frame)
  const output = await poster
    .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .timeout({ seconds: 10 })
    .toBuffer()
  // WHY: Sharp has its own operation deadline and may finish after the worker's lease is lost.
  if (signal.aborted) throw new MediaWorkerError('RENDER_FAILED')
  if (output.length > maxResultBytes) throw new MediaWorkerError('OUTPUT_TOO_LARGE')
  return output
}

function trackReads(read: ReadRange) {
  const stats = { requests: 0, bytes: 0 }
  const countedRead: ReadRange = (range) => {
    const { start, end } = range
    stats.requests++
    stats.bytes += end - start + 1
    return read(range)
  }
  return { read: countedRead, stats }
}

export async function renderThumbnail(job: MediaClaim, { read, signal: disconnected, onDimensions }: SourceReader): Promise<Buffer> {
  const source = describeSource(job)
  const startTime = performance.now()
  let candidates = 0, success = false
  const tracked = trackReads(read)
  // WHY: Propagate timeout, lease loss and shutdown to the FFmpeg child and outstanding reads.
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(RENDER_DEADLINE_MS)])
  try {
    const input = await readSource(source, { read: tracked.read, signal, onDimensions })
    signal.throwIfAborted()
    candidates = Buffer.isBuffer(input) ? 1 : input.length
    const output = await encodePoster(input, signal)
    success = true
    return output
  } catch (error) {
    if (error instanceof MediaWorkerError) throw error
    throw new MediaWorkerError('RENDER_FAILED')
  } finally {
    recordRender(source.kind, { frames: candidates, ...tracked.stats, ms: performance.now() - startTime, success })
  }
}
