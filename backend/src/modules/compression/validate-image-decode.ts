import { animationDurationMs, maxRasterPixels, withinAnimationBudget, withinRasterBudget } from './raster-budget.js'
import sharp, { type Metadata } from 'sharp'
import { check, unsafe } from './validate-io.js'

const MAX_DIMENSION = 16_383
const MAX_EXIF_ORIENTATION = 8
const DEFAULT_BITS_PER_SAMPLE = 8
const MAX_BITS_PER_SAMPLE = 8
const SHARP_TIMEOUT_SECONDS = 15
const BYTES_PER_PIXEL = 4

export type RasterInput = Buffer | string
export type DecodedImage = { meta: Metadata; bytes: RasterInput; width: number; height: number }
type DecodeOptions = { bytes: RasterInput; expected: string; frames: number; signal: AbortSignal }
type DecodedLayout = { width: number; height: number; pages: number }
type MetadataCheckOptions = { meta: Metadata; expected: string; frames: number }

function validateDecodedDimensions(meta: Metadata, layout: DecodedLayout): void {
  if (
    !Number.isInteger(layout.width) ||
    !Number.isInteger(layout.height) ||
    layout.width <= 0 ||
    layout.height <= 0 ||
    layout.width > MAX_DIMENSION ||
    layout.height > MAX_DIMENSION ||
    meta.height !== layout.height * layout.pages
  )
    unsafe()
}

function validateDecodedPages(options: { layout: DecodedLayout; frames: number; delays: number[] | undefined }): void {
  const { layout, frames, delays } = options
  if (!Number.isInteger(layout.pages) || layout.pages !== frames) unsafe()
  if (layout.pages === 1) {
    if (!withinRasterBudget(layout.width * layout.height, layout.pages)) unsafe()
    return
  }
  const durationMs = animationDurationMs(delays)
  if (durationMs === undefined || !withinAnimationBudget({ width: layout.width, height: layout.height, frames: layout.pages, durationMs })) unsafe()
}

function validateDecodedFormat(meta: Metadata, expected: string): void {
  if (
    meta.format !== expected ||
    meta.depth !== 'uchar' ||
    !['srgb', 'rgb', 'b-w'].includes(meta.space) ||
    (meta.bitsPerSample ?? DEFAULT_BITS_PER_SAMPLE) > MAX_BITS_PER_SAMPLE
  )
    unsafe()
}

function hasUnexpectedDecodedMetadata(meta: Metadata): boolean {
  return (
    Boolean(meta.subifds) ||
    Boolean(meta.levels?.length) ||
    Boolean(meta.iptc) ||
    Boolean(meta.tifftagPhotoshop)
  )
}

function validateDecodedSideMetadata(meta: Metadata): void {
  if (
    hasUnexpectedDecodedMetadata(meta) ||
    (meta.hasProfile && !meta.icc) ||
    (meta.orientation !== undefined &&
      (!Number.isInteger(meta.orientation) ||
        meta.orientation < 1 ||
        meta.orientation > MAX_EXIF_ORIENTATION))
  )
    unsafe()
}

function validateAnimationDelays(meta: Metadata, layout: DecodedLayout): void {
  if (
    layout.pages > 1 &&
    (!Array.isArray(meta.delay) ||
      meta.delay.length !== layout.pages ||
      meta.delay.some((delay) => !Number.isInteger(delay) || delay <= 0))
  )
    unsafe()
}

function validateDecodedMetadata(options: MetadataCheckOptions): DecodedLayout {
  const pages = options.meta.pages ?? 1
  const width = options.meta.width
  const height = options.meta.pageHeight ?? options.meta.height
  const layout = { width, height, pages }
  validateDecodedDimensions(options.meta, layout)
  validateDecodedPages({ layout, frames: options.frames, delays: options.meta.delay })
  validateDecodedFormat(options.meta, options.expected)
  validateDecodedSideMetadata(options.meta)
  validateAnimationDelays(options.meta, layout)
  return layout
}

export async function decodeImage(options: DecodeOptions): Promise<DecodedImage> {
  const { bytes, expected, frames, signal } = options
  check(signal)
  const sharpOptions = { animated: true, failOn: 'warning' as const, limitInputPixels: false as const }
  let meta: Metadata, layout: DecodedLayout
  try {
    meta = await sharp(bytes, sharpOptions).timeout({ seconds: SHARP_TIMEOUT_SECONDS }).metadata()
    check(signal)
    layout = validateDecodedMetadata({ meta, expected, frames })
  } catch {
    unsafe()
  }
  check(signal)
  return { meta, bytes, width: layout.width, height: layout.height }
}

const maxBatchFrames = 16
const maxBatchPixels = 16_000_000

export function imageBatchSize(width: number, height: number): number {
  return Math.max(1, Math.min(maxBatchFrames, Math.floor(maxBatchPixels / (width * height))))
}

export async function decodeImageBatch(image: DecodedImage, { page, pages, signal }: { page: number; pages: number; signal: AbortSignal }): Promise<Buffer> {
  check(signal)
  try {
    const pixels = await sharp(image.bytes, { page, pages, failOn: 'warning', limitInputPixels: maxRasterPixels, sequentialRead: true })
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
      .toBuffer()
    if (pixels.length !== image.width * image.height * pages * BYTES_PER_PIXEL) unsafe()
    check(signal)
    return pixels
  } catch {
    unsafe()
  }
}
