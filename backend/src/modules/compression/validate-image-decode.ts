import sharp, { type Metadata } from 'sharp'
import { check, unsafe } from './validate-io.js'

// WHY: Conservative limits include all animation frames; Sharp buffers input and decoded output, so it is only used for small images.
const MAX_PIXELS = 30_000_000
const MAX_FRAMES = 120
const MAX_DIMENSION = 16_383
const MAX_EXIF_ORIENTATION = 8
const DEFAULT_BITS_PER_SAMPLE = 8
const MAX_BITS_PER_SAMPLE = 8
const SHARP_TIMEOUT_SECONDS = 15
const BYTES_PER_PIXEL = 4

export type DecodedImage = { meta: Metadata; pixels: Buffer }
type DecodeOptions = { bytes: Buffer; expected: string; frames: number; signal: AbortSignal }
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

function validateDecodedPages(layout: DecodedLayout, frames: number): void {
  if (
    !Number.isInteger(layout.pages) ||
    layout.pages !== frames ||
    layout.pages > MAX_FRAMES ||
    layout.width * layout.height * layout.pages > MAX_PIXELS
  )
    unsafe()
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
  validateDecodedPages(layout, options.frames)
  validateDecodedFormat(options.meta, options.expected)
  validateDecodedSideMetadata(options.meta)
  validateAnimationDelays(options.meta, layout)
  return layout
}

export async function decodeImage(options: DecodeOptions): Promise<DecodedImage> {
  const { bytes, expected, frames, signal } = options
  check(signal)
  const sharpOptions = { animated: true, failOn: 'warning' as const, limitInputPixels: MAX_PIXELS }
  let meta: Metadata, pixels: Buffer
  try {
    meta = await sharp(bytes, sharpOptions).timeout({ seconds: SHARP_TIMEOUT_SECONDS }).metadata()
    check(signal)
    const layout = validateDecodedMetadata({ meta, expected, frames })
    pixels = await sharp(bytes, sharpOptions)
      .toColourspace('srgb')
      .ensureAlpha()
      .raw()
      .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
      .toBuffer()
    if (pixels.length !== layout.width * layout.height * layout.pages * BYTES_PER_PIXEL) unsafe()
  } catch {
    unsafe()
  }
  check(signal)
  return { meta, pixels }
}
