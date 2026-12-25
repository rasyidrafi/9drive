import { maxEdge, maxResultBytes, profileVersion } from '../media/profile.js'
import sharp from 'sharp'
import {
  decodeFirstFramePng, decodeRepresentativeFramePng, hasMoovBox, MAX_INPUT_PIXELS, synthesizeFaststart,
} from '../files/thumbnail-media.js'
import { MediaWorkerError, type MediaClaim } from './types.js'

export const MAX_STILL_BYTES = 16 * 1024 * 1024
export const VIDEO_WINDOW_BYTES = 512 * 1024
export const MAX_OUTPUT_BYTES = maxResultBytes

const sharpImages = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])
const heicImages = new Set(['image/heic', 'image/heif'])
const videos = new Set(['video/mp4', 'video/quicktime', 'video/webm'])
const movFamily = new Set(['video/mp4', 'video/quicktime'])

// Advertise MIME formats, not provider credentials or paths.
export const MEDIA_FORMATS = [...sharpImages, ...heicImages, ...videos]

// Trust neither the declared MIME type nor the bytes. Only buffer-backed raster
// loaders are enabled; in particular SVG and any path/network loaders are off.
sharp.cache(false)
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({ operation: [
  'VipsForeignLoadJpegBuffer', 'VipsForeignLoadPngBuffer', 'VipsForeignLoadWebpBuffer',
  'VipsForeignLoadNsgifBuffer', 'VipsForeignLoadHeifBuffer',
] })

export type ReadRange = (start: number, end: number, total: number, signal: AbortSignal) => Promise<Buffer>

function sourceSize(size: string): number {
  if (!/^[0-9]{1,16}$/.test(size)) throw new MediaWorkerError('INVALID_JOB')
  const total = Number(size)
  if (!Number.isSafeInteger(total) || total <= 0) throw new MediaWorkerError('INVALID_JOB')
  return total
}

async function window(read: ReadRange, start: number, length: number, total: number, signal: AbortSignal) {
  const bytes = await read(start, start + length - 1, total, signal)
  if (bytes.length !== length) throw new MediaWorkerError('INPUT_UNAVAILABLE')
  return bytes
}

/** Profile 1: 384px inside, no enlargement, WebP quality 75, metadata stripped. */
export async function renderThumbnail(job: MediaClaim, read: ReadRange, disconnected: AbortSignal): Promise<Buffer> {
  if (job.profileVersion !== profileVersion) throw new MediaWorkerError('UNSUPPORTED_PROFILE')
  const mime = job.mimeType.toLowerCase()
  const image = job.task === 'image.thumbnail' && (sharpImages.has(mime) || heicImages.has(mime))
  const video = job.task === 'video.thumbnail' && videos.has(mime)
  if (!image && !video) throw new MediaWorkerError('UNSUPPORTED_MEDIA')
  const total = sourceSize(job.sizeBytes)
  if (image && total > MAX_STILL_BYTES) throw new MediaWorkerError('INPUT_TOO_LARGE')

  // The FFmpeg child is killed on timeout, loss of lease or shutdown. Sharp
  // has its own operation deadline and is checked again before publication.
  const signal = AbortSignal.any([disconnected, AbortSignal.timeout(45_000)])
  let input: Buffer
  if (image) {
    input = await window(read, 0, total, total, signal)
  } else {
    const head = await window(read, 0, Math.min(total, VIDEO_WINDOW_BYTES), total, signal)
    input = head
    if (total > VIDEO_WINDOW_BYTES && movFamily.has(mime) && !hasMoovBox(head)) {
      const tail = await window(read, total - VIDEO_WINDOW_BYTES, VIDEO_WINDOW_BYTES, total, signal)
      input = synthesizeFaststart(head, tail, total) ?? head
    }
  }
  if (signal.aborted) throw new MediaWorkerError('RENDER_FAILED')

  try {
    if (video) {
      // Select a representative frame among up to 24 frames in the bounded
      // head window; a truncated/short stream can still use its first frame.
      try {
        input = await decodeRepresentativeFramePng(input, signal)
      } catch {
        if (signal.aborted) throw new MediaWorkerError('RENDER_FAILED')
        input = await decodeFirstFramePng(input, signal)
      }
    } else if (heicImages.has(mime)) {
      input = await decodeFirstFramePng(input, signal)
    }
    if (signal.aborted) throw new MediaWorkerError('RENDER_FAILED')
    const output = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
      .autoOrient()
      .resize(maxEdge, maxEdge, { fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .timeout({ seconds: 10 })
      .toBuffer()
    if (signal.aborted) throw new MediaWorkerError('RENDER_FAILED')
    if (output.length > MAX_OUTPUT_BYTES) throw new MediaWorkerError('OUTPUT_TOO_LARGE')
    return output
  } catch (error) {
    if (error instanceof MediaWorkerError) throw error
    throw new MediaWorkerError('RENDER_FAILED')
  }
}
