import { maxImageBytes } from '../media-frames/timeline.js'
import { imageFormats, maxEdge, maxResultBytes, profileVersion, supportedFormats, videoFormats } from '../media/profile.js'
import sharp from 'sharp'
import { sampleAnimation, sampleVideo, type Frame, type ReadRange } from '../media-frames/sample.js'
import { rankFrames } from '../media-frames/frame-score.js'
import { decodeFirstFramePng, MAX_INPUT_PIXELS } from '../media-frames/still.js'
import { recordRender } from './metrics.js'
import { MediaWorkerError, type MediaClaim } from './types.js'

const images = new Set<string>(imageFormats)
const heicImages = new Set(['image/heic', 'image/heif'])
const videos = new Set<string>(videoFormats)

// Advertise MIME formats, not provider credentials or paths.
export const MEDIA_FORMATS = [...supportedFormats]

// Trust neither the declared MIME type nor the bytes. Only buffer-backed raster
// loaders are enabled; in particular SVG and any path/network loaders are off.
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

async function readImage(read: ReadRange, total: number, signal: AbortSignal) {
  const bytes = await read(0, total - 1, total, signal)
  if (bytes.length !== total) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  return bytes
}

function candidateImage({ rgba, width, height }: Frame) {
  return sharp(rgba, { raw: { width, height, channels: 4 } })
}

/** Profile 1: 384px inside, no enlargement, WebP quality 75, metadata stripped. */
export async function renderThumbnail(job: MediaClaim, read: ReadRange, disconnected: AbortSignal): Promise<Buffer> {
  if (job.profileVersion !== profileVersion) throw new MediaWorkerError('UNSUPPORTED_PROFILE')
  const mime = job.mimeType.toLowerCase()
  const image = job.task === 'image.thumbnail' && images.has(mime)
  const video = job.task === 'video.thumbnail' && videos.has(mime)
  if (!image && !video) throw new MediaWorkerError('UNSUPPORTED_MEDIA')
  const total = sourceSize(job.sizeBytes)
  if (image && total > maxImageBytes) throw new MediaWorkerError('INPUT_TOO_LARGE')

  // The FFmpeg child is killed on timeout, loss of lease or shutdown. Sharp
  // has its own operation deadline and is checked again before publication.
  const startTime = performance.now()
  let requests = 0, bytes = 0, candidates = 0, success = false
  const countedRead: ReadRange = (start, end, size, signal) => {
    requests++
    bytes += end - start + 1
    return read(start, end, size, signal)
  }
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(45_000)])
  try {
    signal.throwIfAborted()
    let source: Frame[] | Buffer
    if (video) {
      source = await sampleVideo(total, countedRead, signal)
      if (!source.length) throw new MediaWorkerError('RENDER_FAILED')
    } else {
      const input = await readImage(countedRead, total, signal)
      signal.throwIfAborted()
      if (heicImages.has(mime)) {
        source = await decodeFirstFramePng(input, signal)
      } else {
        const frames = mime === 'image/jpeg' ? [] : await sampleAnimation(input, mime, signal)
        source = frames.length ? frames : input
      }
    }
    signal.throwIfAborted()
    candidates = Buffer.isBuffer(source) ? 1 : source.length
    const poster = Buffer.isBuffer(source)
      ? sharp(source, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 }).autoOrient()
      : candidateImage(rankFrames(source)[0].frame)
    const output = await poster
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .timeout({ seconds: 10 })
      .toBuffer()
    if (signal.aborted) throw new MediaWorkerError('RENDER_FAILED')
    if (output.length > maxResultBytes) throw new MediaWorkerError('OUTPUT_TOO_LARGE')
    success = true
    return output
  } catch (error) {
    if (error instanceof MediaWorkerError) throw error
    throw new MediaWorkerError('RENDER_FAILED')
  } finally {
    recordRender(video ? 'video' : 'image', candidates, requests, bytes, performance.now() - startTime, success)
  }
}
