import sharp from 'sharp'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { sampleAnimation, sampleVideo } from '../media-frames/sample.js'
import { decodeFirstFramePng, MAX_INPUT_PIXELS } from '../media-frames/still.js'
import { selectFrames, type SelectedFrame } from './frame-selection.js'
import { MAX_PREVIEW_BYTES } from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import {
  type FileWithAccount,
  MAX_STILL_BYTES,
  sourceReader,
  tooLarge,
  unavailable,
  unsupported,
} from './still-preview-source.js'

const COMPACT_EDGE = 384
const DETAILED_EDGE = 1536
type PreviewEdge = typeof COMPACT_EDGE | typeof DETAILED_EDGE
const FORMAT_BOX_TYPE_START = 4
const FORMAT_BOX_BRAND_START = 8
const FORMAT_BOX_BRAND_END = 12
const MAX_CONCURRENT_RENDERS = 4
const RENDER_TIMEOUT_MS = 15_000

// WHY: This libheif build handles AV1 stills but not HEVC; route HEIC/HEIF to ffmpeg.
const sharpMimeTypes = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'])
const heicMimeTypes = new Set(['image/heic', 'image/heif'])
let running = 0
let videoRunning = false

// WHY: MIME metadata is untrusted; libvips may only use raster buffer loaders and must not cache sources.
sharp.cache(false)
sharp.block({ operation: ['VipsForeignLoad'] })
sharp.unblock({
  operation: [
    'VipsForeignLoadJpegBuffer',
    'VipsForeignLoadPngBuffer',
    'VipsForeignLoadWebpBuffer',
    'VipsForeignLoadNsgifBuffer',
    'VipsForeignLoadHeifBuffer',
  ],
})

async function sharpThumbnail(input: Buffer | Uint8Array, edge: PreviewEdge) {
  // WHY: Sharp strips metadata by default; retaining it could expose private source data.
  return await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
    .autoOrient()
    .resize(edge, edge, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 75 })
    .timeout({ seconds: 5 })
    .toBuffer()
}

async function withRenderSlot<T>(
  disconnected: AbortSignal,
  render: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (disconnected.aborted) throw unavailable()
  if (running >= MAX_CONCURRENT_RENDERS)
    throw new HttpError(HTTP.TOO_MANY_REQUESTS, 'THUMBNAIL_BUSY', 'Retry thumbnail later.')
  running++
  try {
    return await render(AbortSignal.any([disconnected, AbortSignal.timeout(RENDER_TIMEOUT_MS)]))
  } finally {
    running--
  }
}

type VisualFrameOptions = {
  file: FileWithAccount
  task: string
  edge: PreviewEdge
  signal: AbortSignal
  singleFrame?: boolean
}

type RenderOptions = VisualFrameOptions & { total: number; singleFrame: boolean }

async function renderVideo({ file, task, edge, singleFrame, total, signal }: RenderOptions) {
  // WHY: A detailed video decode can hold eight 1536-edge RGBA canvases plus the decoder; reserve other slots for images.
  if (videoRunning)
    throw new HttpError(HTTP.TOO_MANY_REQUESTS, 'THUMBNAIL_BUSY', 'Retry video later.')
  videoRunning = true
  try {
    const read = sourceReader({ file, video: true })
    const frames = await sampleVideo({ total, read, signal, edge, faceSampling: task === 'face.analysis' }).catch(() => {
      throw unavailable()
    })
    if (!frames.length) throw unsupported()
    return await selectFrames(frames, { task, video: true, signal, singleFrame })
  } finally {
    videoRunning = false
  }
}

async function renderHeic(
  input: Buffer,
  { edge, signal }: { edge: PreviewEdge; signal: AbortSignal },
) {
  // WHY: ffmpeg also accepts movies; do not decode a renamed MP4 as HEIF.
  if (
    input.toString('latin1', FORMAT_BOX_TYPE_START, FORMAT_BOX_BRAND_START) !== 'ftyp' ||
    !['heic', 'heix', 'mif1'].includes(
      input.toString('latin1', FORMAT_BOX_BRAND_START, FORMAT_BOX_BRAND_END),
    )
  )
    throw unsupported()
  return [
    {
      encoded: await sharpThumbnail(
        await decodeFirstFramePng({ input, signal, edge: edge === DETAILED_EDGE ? edge : undefined }),
        edge,
      ),
      timestampMs: 0,
    },
  ]
}

async function renderStill({ file, task, edge, singleFrame, total, signal }: RenderOptions) {
  const mimeType = file.mimeType.toLowerCase()
  const read = sourceReader({ file, video: false })
  const input = await read({ start: 0, end: total - 1, total, signal }).catch((error) => {
    if (error instanceof HttpError) throw error
    throw unavailable()
  })
  signal.throwIfAborted()
  if (heicMimeTypes.has(mimeType)) return await renderHeic(input, { edge, signal })
  const meta = await sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
  const actual = meta.format === 'heif' && meta.compression === 'av1' ? 'avif' : meta.format
  if (`image/${actual}` !== mimeType) throw unsupported()
  const frames =
    actual === 'gif' || actual === 'webp'
      ? await sampleAnimation({
          input,
          mime: mimeType,
          signal,
          options: { edge, requireComplete: true },
        })
      : []
  return frames.length
    ? await selectFrames(frames, { task, video: false, signal, singleFrame })
    : [{ encoded: await sharpThumbnail(input, edge), timestampMs: 0 }]
}

export async function createVisualFrames({
  file,
  task,
  edge,
  signal: disconnected,
  singleFrame = false,
}: VisualFrameOptions): Promise<SelectedFrame[]> {
  const mimeType = file.mimeType.toLowerCase()
  const video = isVideo(mimeType)
  if (
    !mediaAllowsTask(mimeType, task) ||
    (!video && !heicMimeTypes.has(mimeType) && !sharpMimeTypes.has(mimeType))
  )
    throw unsupported()
  const total = Number(file.sizeBytes)
  if (!Number.isSafeInteger(total) || total <= 0) throw unsupported()
  // WHY: Cap both the declared still size and actual streamed bytes.
  if (!video && file.sizeBytes > MAX_STILL_BYTES) throw tooLarge()

  return await withRenderSlot(disconnected, async (signal) => {
    const render = video ? renderVideo : renderStill
    const output = await render({ file, task, edge, singleFrame, total, signal }).catch(
      (error: unknown) => {
        if (signal.aborted) throw unavailable()
        if (error instanceof HttpError) throw error
        throw unsupported()
      },
    )
    if (signal.aborted) throw unavailable()
    if (output.some((frame) => frame.encoded.length > MAX_PREVIEW_BYTES)) throw tooLarge()
    return output
  })
}
