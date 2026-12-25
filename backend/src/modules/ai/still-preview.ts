import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { ConnectedAccount, File } from '@prisma/client'
import sharp from 'sharp'
import { createHash } from 'node:crypto'
import { abortable } from '../media-frames/abortable.js'
import { sampleAnimation, sampleVideo, type ReadRange } from '../media-frames/sample.js'
import { selectFrames } from './frame-selection.js'
import { MAX_PREVIEW_BYTES } from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { HttpError } from '../../utils/http-error.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { normalizeHeaders } from '../files/stream-google-file.js'
import {
  decodeFirstFramePng, MAX_INPUT_PIXELS,
} from '../media-frames/still.js'

type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type PreviewEdge = 384 | 1536

// Still images decoded in-process by sharp (libvips). AVIF joins these:
// sharp's heif loader decodes AV1 stills; it cannot decode HEVC stills, so
// HEIC/HEIF fall through to the ffmpeg path below.
const sharpMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])
// HEIC/HEIF stills are read with the same bounded 16 MiB still reader as
// the sharp images, then decoded by ffmpeg (sharp's libheif build refuses
// HEVC stills).
const heicMimeTypes = new Set(['image/heic', 'image/heif'])
const maxBytes = 16 * 1024 * 1024
let running = 0
let videoRunning = false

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

async function fetchRange(
  file: FileWithAccount,
  range: string,
  signal: AbortSignal,
) {
  if (file.provider === 's3') {
    const config = await abortable(signal, () => getS3ConfigForAccount(file.connectedAccountId, file.userId))
    const client = createS3Client(config, { maxAttempts: 1 })
    const destroy = () => { try { client.destroy() } catch { /* noop */ } }
    try {
      const response = await client.send(new GetObjectCommand({
        Bucket: config.bucket, Key: file.providerFileId, Range: range,
      }), { abortSignal: signal })
      if (!response.Body) throw new Error('Missing media body')
      const web = response.Body.transformToWebStream()
      return { stream: web as unknown as AsyncIterable<Uint8Array>,
        destroy: () => { void web.cancel().catch(() => {}); destroy() },
        status: response.$metadata?.httpStatusCode, range: response.ContentRange,
        length: response.ContentLength?.toString(), encoding: response.ContentEncoding, etag: response.ETag }
    } catch (error) {
      destroy()
      throw error
    }
  }
  if (file.provider !== 'google_drive') throw unavailable()
  const auth = await abortable(signal, () => getAuthedGoogleClient(file.connectedAccount))
  const headers = normalizeHeaders(await abortable(signal, () => auth.getRequestHeaders()))
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.providerFileId)}?alt=media`, {
    headers: { ...headers, Range: range, 'Accept-Encoding': 'identity' }, signal,
  })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Media download failed')
  }
  return { stream: response.body, destroy: () => { response.body?.cancel().catch(() => undefined) },
    status: response.status, range: response.headers.get('content-range'), length: response.headers.get('content-length'),
    encoding: response.headers.get('content-encoding'), etag: response.headers.get('etag') }
}

function sourceReader(file: FileWithAccount, video: boolean): ReadRange {
  let validator: string | undefined
  return async (start, end, total, signal) => {
    const origin = await fetchRange(file, `bytes=${start}-${end}`, signal)
    try {
      const size = end - start + 1
      if (origin.encoding && origin.encoding.toLowerCase() !== 'identity') throw unavailable()
      if (origin.length != null && origin.length !== String(size)) throw unavailable()
      if (video || origin.status === 206 || origin.range != null) {
        if (origin.status !== 206 || origin.range !== `bytes ${start}-${end}/${total}`) throw unavailable()
      }
      // No mixing source revisions across seeks. A single complete read
      // needs no cross-request validator.
      if (video && size !== total) {
        if (!origin.etag || origin.etag.startsWith('W/')) throw unavailable()
        validator ??= origin.etag
        if (validator !== origin.etag) throw unavailable()
      }
      const bytes = await collectBounded(origin.stream, video ? size : maxBytes)
      if (bytes.length !== size) throw video ? unavailable() : unsupported()
      if (size === total && file.checksum && /^[a-f\d]{32}$/i.test(file.checksum)
        && createHash('md5').update(bytes).digest('hex') !== file.checksum.toLowerCase()) throw unavailable()
      return bytes
    } finally {
      origin.destroy()
    }
  }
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

export async function createVisualFrames(file: FileWithAccount, task: string, edge: PreviewEdge,
  disconnected: AbortSignal, singleFrame = false): Promise<Buffer[]> {
  const mimeType = file.mimeType.toLowerCase()
  const isHeic = heicMimeTypes.has(mimeType)
  const video = isVideo(mimeType)
  if (!mediaAllowsTask(mimeType, task) || (!video && !isHeic && !sharpMimeTypes.has(mimeType))) throw unsupported()
  const total = Number(file.sizeBytes)
  if (!Number.isSafeInteger(total) || total <= 0) throw unsupported()
  // Both the declared size and the actual streamed bytes are capped.
  if (!video && file.sizeBytes > maxBytes) throw tooLarge()

  return withRenderSlot(disconnected, async (signal) => {
    const read = sourceReader(file, video)
    let output: Buffer[]
    try {
      if (video) {
        // Reserve the remaining slots for images. A detailed video decode can
        // temporarily hold up to eight 1536-edge RGBA canvases plus the decoder.
        if (videoRunning) throw new HttpError(429, 'THUMBNAIL_BUSY', 'Retry video later.')
        videoRunning = true
        try {
          const frames = await sampleVideo(total, read, signal, edge).catch(() => { throw unavailable() })
          if (!frames.length) throw unsupported()
          output = await selectFrames(frames, task, true, signal, singleFrame)
        } finally {
          videoRunning = false
        }
      } else {
        const input = await read(0, total - 1, total, signal).catch(error => {
          if (error instanceof HttpError) throw error
          throw unavailable()
        })
        signal.throwIfAborted()
        if (isHeic) {
          // ffmpeg also accepts movies; never treat a renamed MP4 as HEIF.
          if (input.toString('latin1', 4, 8) !== 'ftyp' || !['heic', 'heix', 'mif1'].includes(input.toString('latin1', 8, 12))) throw unsupported()
          output = [await sharpThumbnail(await decodeFirstFramePng(input, signal, edge === 1536 ? edge : undefined), edge)]
        } else {
          const meta = await sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
          const actual = meta.format === 'heif' && meta.compression === 'av1' ? 'avif' : meta.format
          if (`image/${actual}` !== mimeType) throw unsupported()
          const frames = actual === 'gif' || actual === 'webp'
            ? await sampleAnimation(input, mimeType, signal, { edge, requireComplete: true }) : []
          output = frames.length ? await selectFrames(frames, task, false, signal, singleFrame) : [await sharpThumbnail(input, edge)]
        }
      }
    } catch (error) {
      if (signal.aborted) throw unavailable()
      if (error instanceof HttpError) throw error
      throw unsupported()
    }
    if (signal.aborted) throw unavailable()
    if (output.some(frame => frame.length > MAX_PREVIEW_BYTES)) throw tooLarge()
    return output
  })
}
