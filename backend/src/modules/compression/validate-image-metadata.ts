import { unsafe } from './validate-io.js'
import { validateGeneratedExif } from './validate-image-exif.js'
import { decodeImageBatch, imageBatchSize, type DecodedImage } from './validate-image-decode.js'
import type { Density, ImageFacts } from './validate-image-types.js'
import type { Metadata } from 'sharp'

const DEFAULT_METADATA_DPI = 72
const DEFAULT_ORIENTATION = 1
const BYTES_PER_PIXEL = 4
const ALPHA_OFFSET = 3
const COLOR_CHANNELS = 3
const MAX_CHANNEL_DELTA = 45
const MAX_MEAN_CHANNEL_ERROR = 16
const MAX_LARGE_DIFFERENCE_RATIO = 0.1

export function validateMetadataPresence(meta: Metadata, facts: ImageFacts): void {
  if (
    Boolean(meta.exif) !== facts.exif ||
    Boolean(meta.icc) !== facts.icc ||
    Boolean(meta.xmp) !== facts.xmp
  )
    unsafe()
}

function sameOptionalBuffer(left: Buffer | undefined, right: Buffer | undefined): boolean {
  if (!left) return !right
  if (!right) return false
  return left.equals(right)
}

function validateOptionalMetadataBuffers(source: Metadata, output: Metadata): void {
  if (
    !sameOptionalBuffer(source.icc, output.icc) ||
    !sameOptionalBuffer(source.xmp, output.xmp) ||
    !sameOptionalBuffer(source.iptc, output.iptc) ||
    !sameOptionalBuffer(source.tifftagPhotoshop, output.tifftagPhotoshop)
  )
    unsafe()
}

function validateExifMetadata(options: {
  source: Metadata
  output: Metadata
  density?: Density
}): void {
  const { source, output, density } = options
  if (source.exif) {
    if (!output.exif || !source.exif.equals(output.exif)) unsafe()
  } else if (density && !output.exif) {
    unsafe()
  }
  if (!source.exif && output.exif) {
    validateGeneratedExif({
      exif: output.exif,
      width: source.width,
      height: source.pageHeight ?? source.height,
      density,
      defaultDpi: source.density ?? DEFAULT_METADATA_DPI,
    })
  }
}

function validateMetadataFlags(source: Metadata, output: Metadata): void {
  if (
    (source.orientation ?? DEFAULT_ORIENTATION) !== (output.orientation ?? DEFAULT_ORIENTATION) ||
    source.hasProfile !== output.hasProfile ||
    Boolean(source.comments?.length) ||
    Boolean(output.comments?.length)
  )
    unsafe()
}

export function validateEquivalentMetadata(options: {
  source: Metadata
  output: Metadata
  density?: Density
}): void {
  validateOptionalMetadataBuffers(options.source, options.output)
  validateExifMetadata(options)
  validateMetadataFlags(options.source, options.output)
}

export function validateAnimationShape(options: {
  source: Metadata
  output: Metadata
  sourceFrames: number
  outputFrames: number
}): void {
  const { source, output } = options
  validateAnimationGeometry(source, output)
  validateAnimationTiming(options)
}

function validateAnimationGeometry(source: Metadata, output: Metadata): void {
  if (
    source.width !== output.width ||
    (source.pageHeight ?? source.height) !== (output.pageHeight ?? output.height)
  )
    unsafe()
}

function validateAnimationTiming(options: {
  source: Metadata
  output: Metadata
  sourceFrames: number
  outputFrames: number
}): void {
  if (
    options.sourceFrames !== options.outputFrames ||
    (options.source.loop ?? 0) !== (options.output.loop ?? 0) ||
    JSON.stringify(options.source.delay ?? []) !== JSON.stringify(options.output.delay ?? [])
  )
    unsafe()
}

function validateFrameDifference(options: {
  difference: number
  bad: number
  frameBytes: number
}): void {
  const samples = (options.frameBytes / BYTES_PER_PIXEL) * COLOR_CHANNELS
  if (
    options.difference > samples * MAX_MEAN_CHANNEL_ERROR ||
    options.bad > samples * MAX_LARGE_DIFFERENCE_RATIO
  )
    unsafe()
}

export function compareImageFrame(options: {
  sourcePixels: Buffer
  outputPixels: Buffer
  frameStart: number
  frameBytes: number
  lossless: boolean
}): void {
  let difference = 0
  let bad = 0
  const end = options.frameStart + options.frameBytes
  for (let at = options.frameStart; at < end; at += BYTES_PER_PIXEL) {
    if (options.sourcePixels[at + ALPHA_OFFSET] !== options.outputPixels[at + ALPHA_OFFSET])
      unsafe()
    for (let channel = 0; channel < COLOR_CHANNELS; channel++) {
      const delta = Math.abs(
        options.sourcePixels[at + channel] - options.outputPixels[at + channel],
      )
      if (options.lossless && delta !== 0) unsafe()
      difference += delta
      if (delta > MAX_CHANNEL_DELTA) bad++
    }
  }
  validateFrameDifference({ difference, bad, frameBytes: options.frameBytes })
}

// WHY: PNG, GIF and lossless WebP require identical decoded RGBA; JPEG allows global/per-frame similarity plus exact alpha.
// WHY: This is not a proof of provenance.
export async function compareDecodedPixels(options: {
  source: DecodedImage
  output: DecodedImage
  frames: number
  lossless: boolean
  signal: AbortSignal
}): Promise<void> {
  if (options.source.width !== options.output.width || options.source.height !== options.output.height) unsafe()
  const frameBytes = options.source.width * options.source.height * BYTES_PER_PIXEL
  const batchSize = imageBatchSize(options.source.width, options.source.height)
  for (let page = 0; page < options.frames; page += batchSize) {
    const count = Math.min(batchSize, options.frames - page)
    const sourcePixels = await decodeImageBatch(options.source, { page, pages: count, signal: options.signal })
    const outputPixels = await decodeImageBatch(options.output, { page, pages: count, signal: options.signal })
    for (let index = 0; index < count; index++) {
      compareImageFrame({ sourcePixels, outputPixels, frameStart: index * frameBytes, frameBytes, lossless: options.lossless })
    }
  }
}
