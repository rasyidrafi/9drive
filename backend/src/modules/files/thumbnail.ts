import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File } from '@prisma/client'
import sharp from 'sharp'
import { HttpError } from '../../utils/http-error.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { recordCaptureDate } from './capture-date.js'
import { normalizeHeaders } from './stream-google-file.js'
import {
  decodeFirstFramePng, hasMoovBox, MAX_INPUT_PIXELS, synthesizeFaststart,
} from './thumbnail-media.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type PreviewEdge = 384 | 1536

// Still images decoded in-process by sharp (libvips). AVIF joins these:
// sharp's heif loader decodes AV1 stills; it cannot decode HEVC stills, so
// HEIC/HEIF fall through to the ffmpeg path below.
const sharpMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])
// HEIC/HEIF stills are read with the same bounded 16 MiB still reader as
// the sharp images, then decoded by ffmpeg (sharp's libheif build refuses
// HEVC stills). Capture-date enrichment runs on the original bytes after a
// successful decode, exactly like the sharp still path.
const heicMimeTypes = new Set(['image/heic', 'image/heif'])
const ffmpegVideoMimeTypes = new Set(['video/mp4', 'video/quicktime', 'video/webm'])
// MOV-family containers that may need the moov relocation synthesis.
const movFamilyMimeTypes = new Set(['video/mp4', 'video/quicktime'])

const maxBytes = 16 * 1024 * 1024
// Bounded windows for video ranged reads. Large videos are never downloaded
// whole (no total-size cap: a >1 GiB video still only fetches two bounded
// windows): a head window (plus, for non-faststart MP4/MOV, a tail window
// used to relocate moov to the front) is enough for one frame.
const videoHeadBytes = 512 * 1024
const videoTailBytes = 512 * 1024
let running = 0

// MIME metadata is untrusted. Restrict libvips itself to raster buffer loaders
// (never SVG, paths or external references), and don't cache source images.
sharp.cache(false)
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({ operation: [
  'VipsForeignLoadJpegBuffer', 'VipsForeignLoadPngBuffer',
  'VipsForeignLoadWebpBuffer', 'VipsForeignLoadNsgifBuffer',
  // AVIF stills only; HEVC stills are refused by libheif in this build and
  // are handled by ffmpeg instead. SVG stays blocked.
  'VipsForeignLoadHeifBuffer',
] })

function tooLarge() {
  return new HttpError(413, 'THUMBNAIL_TOO_LARGE', 'Image exceeds the thumbnail size limit.')
}

function unavailable() {
  return new HttpError(502, 'THUMBNAIL_UNAVAILABLE', 'Could not retrieve image.')
}

function unsupported() {
  return new HttpError(415, 'THUMBNAIL_UNSUPPORTED', 'Cannot generate a thumbnail for this media.')
}

async function collectBounded(body: AsyncIterable<Uint8Array>, cap: number): Promise<Buffer> {
  // Avoid retaining one object per streamed chunk; backing storage is
  // bounded even when a provider sends many tiny chunks.
  let buffer = Buffer.alloc(0)
  let size = 0
  for await (const chunk of body) {
    const nextSize = size + chunk.length
    if (nextSize > cap) throw tooLarge()
    if (nextSize > buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(cap, Math.max(64 * 1024, buffer.length * 2, nextSize)))
      buffer.copy(next, 0, 0, size)
      buffer = next
    }
    buffer.set(chunk, size)
    size = nextSize
  }
  return buffer.subarray(0, size)
}

/**
 * Fetch one bounded byte range of the/provider object. Google Drive and S3
 * both honour Range; if a provider ignores it and streams the whole (huge)
 * object, the caller capped the request window and we abort the read as
 * soon as the window is exceeded (see `readWindow`), so this never buffers
 * an unbounded body either way.
 */
async function fetchRange(
  file: FileWithAccount,
  range: string,
  signal: AbortSignal,
): Promise<{ stream: AsyncIterable<Uint8Array>; destroy: () => void }> {
  if (file.provider === 's3') {
    const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
    const client = createS3Client(config)
    const destroy = () => { try { client.destroy() } catch { /* noop */ } }
    try {
      const response = await client.send(new GetObjectCommand({
        Bucket: config.bucket, Key: file.providerFileId, Range: range,
      }), { abortSignal: signal })
      if (!response.Body) throw new Error('Missing media body')
      const web = response.Body.transformToWebStream()
      return { stream: web as unknown as AsyncIterable<Uint8Array>, destroy }
    } catch (error) {
      destroy()
      throw error
    }
  }
  const auth = await getAuthedGoogleClient(file.connectedAccount)
  const headers = normalizeHeaders(await auth.getRequestHeaders())
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media`, {
    headers: { ...headers, Range: range }, signal,
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Media download failed')
  }
  return { stream: response.body, destroy: () => { response.body?.cancel().catch(() => undefined) } }
}

// Bound network reads as well as memory when a provider ignores Range.
// A prefix is still usable, but never drain the whole video for a suffix.
async function readWindow(file: FileWithAccount, start: number, length: number, signal: AbortSignal) {
  const { stream, destroy } = await fetchRange(file, `bytes=${start}-${start + length - 1}`, signal)
  try {
    const chunks: Uint8Array[] = []
    let remaining = length
    for await (const chunk of stream) {
      if (start && chunk.length > remaining) return null
      chunks.push(chunk.subarray(0, remaining))
      remaining -= chunk.length
      if (!start && remaining <= 0) break
    }
    if (start && remaining !== 0) return null
    return Buffer.concat(chunks)
  } finally {
    destroy()
  }
}

async function readStillImage(file: FileWithAccount, signal: AbortSignal) {
  const { stream, destroy } = await fetchRange(file, `bytes=0-${maxBytes}`, signal)
  try {
    return await collectBounded(stream, maxBytes)
  } finally {
    destroy()
  }
}

async function readVideoInput(file: FileWithAccount, total: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(total) || total <= 0) throw unsupported()
  const head = await readWindow(file, 0, Math.min(videoHeadBytes, total), signal)
  if (!head?.length) throw unavailable()
  if (total <= videoHeadBytes || !movFamilyMimeTypes.has(file.mimeType.toLowerCase()) || hasMoovBox(head)) return head

  // Non-faststart MP4/MOV often stores frame offsets in a trailing moov box.
  const tail = await readWindow(file, total - videoTailBytes, videoTailBytes, signal)
  return tail ? synthesizeFaststart(head, tail, total) ?? head : head
}

async function sharpThumbnail(input: Buffer | Uint8Array, edge: PreviewEdge = 384) {
  // Output metadata is stripped by default; don't call withMetadata/keepMetadata.
  return sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
    .autoOrient()
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .timeout({ seconds: 5 })
    .toBuffer()
}

async function withRenderSlot<T>(disconnected: AbortSignal, render: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (disconnected.aborted) throw unavailable()
  if (running >= 4) throw new HttpError(429, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
  running++
  try {
    return await render(AbortSignal.any([disconnected, AbortSignal.timeout(15_000)]))
  } finally {
    running--
  }
}

async function renderStill(file: FileWithAccount, edge: PreviewEdge, disconnected: AbortSignal, enrich: boolean) {
  const mimeType = file.mimeType.toLowerCase()
  const isHeic = heicMimeTypes.has(mimeType)
  if (!isHeic && !sharpMimeTypes.has(mimeType)) throw unsupported()
  // Both the declared size and the actual streamed bytes are capped.
  if (file.sizeBytes > maxBytes) throw tooLarge()

  return withRenderSlot(disconnected, async (signal) => {
    const input = await readStillImage(file, signal).catch(error => {
      if (error instanceof HttpError) throw error
      throw unavailable()
    })
    if (signal.aborted) throw unavailable()
    let thumbnail: Buffer
    try {
      const frame = isHeic ? await decodeFirstFramePng(input, signal, edge === 1536 ? edge : undefined) : input
      thumbnail = await sharpThumbnail(frame, edge)
    } catch {
      throw unsupported()
    }
    if (signal.aborted) throw unavailable()
    // Only core thumbnails can enrich capture dates. Worker reads neither
    // write file metadata nor hand the source bytes to the disk cache.
    if (enrich && file.mediaIndexedAt == null && file.id) await recordCaptureDate(file, input)
    return thumbnail
  })
}

export function createStillPreview(file: FileWithAccount, edge: PreviewEdge, disconnected: AbortSignal) {
  return renderStill(file, edge, disconnected, false)
}

export async function createThumbnail(file: FileWithAccount, disconnected: AbortSignal) {
  const mimeType = file.mimeType.toLowerCase()
  if (sharpMimeTypes.has(mimeType) || heicMimeTypes.has(mimeType)) return renderStill(file, 384, disconnected, true)
  if (!ffmpegVideoMimeTypes.has(mimeType)) {
    throw new HttpError(415, 'THUMBNAIL_UNSUPPORTED', 'Unsupported media type.')
  }

  return withRenderSlot(disconnected, async (signal) => {
    const total = Number(file.sizeBytes)
    const input = await readVideoInput(file, total, signal).catch(error => {
      if (error instanceof HttpError) throw error
      throw unavailable()
    })
    let frame: Buffer
    try {
      frame = await decodeFirstFramePng(input, signal)
    } catch {
      throw unsupported()
    }
    try {
      return await sharpThumbnail(frame)
    } catch {
      throw unsupported()
    }
  })
}
