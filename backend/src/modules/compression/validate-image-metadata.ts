import { unsafe } from './validate-io.js'
import { validateGeneratedExif } from './validate-image-exif.js'
import { animationTargetSize, planAnimationResample } from './raster-budget.js'
import { decodeImageBatch, imageBatchSize, type DecodedImage } from './validate-image-decode.js'
import type { Density, ImageFacts } from './validate-image-types.js'
import sharp, { type Metadata } from 'sharp'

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

function frameSize(meta: Metadata) {
  return { width: meta.width, height: meta.pageHeight ?? meta.height }
}

function validateStillGeometry(source: Metadata, output: Metadata): void {
  const sourceSize = frameSize(source)
  const outputSize = frameSize(output)
  if (sourceSize.width !== outputSize.width || sourceSize.height !== outputSize.height) unsafe()
}

function validateAnimatedGeometry(source: Metadata, output: Metadata): void {
  const sourceSize = frameSize(source)
  const outputSize = frameSize(output)
  const target = animationTargetSize(sourceSize.width, sourceSize.height)
  if (outputSize.width !== target.width || outputSize.height !== target.height) unsafe()
}

function validateAnimationGeometry(source: Metadata, output: Metadata): void {
  if ((source.pages ?? 1) <= 1) {
    validateStillGeometry(source, output)
    return
  }
  validateAnimatedGeometry(source, output)
}

function validateStillTiming(options: { source: Metadata; output: Metadata; outputFrames: number }): void {
  if (options.outputFrames !== 1) unsafe()
  if (JSON.stringify(options.source.delay ?? []) !== JSON.stringify(options.output.delay ?? [])) unsafe()
}

function validateAnimatedTiming(options: { source: Metadata; output: Metadata; sourceFrames: number; outputFrames: number }): void {
  if (!Array.isArray(options.source.delay)) unsafe()
  if (options.source.delay.length !== options.sourceFrames) unsafe()
  const plan = planAnimationResample(options.source.delay)
  if (options.outputFrames !== plan.delays.length) unsafe()
  if (!Array.isArray(options.output.delay)) unsafe()
  if (JSON.stringify(options.output.delay) !== JSON.stringify(plan.delays)) unsafe()
}

function validateAnimationTiming(options: {
  source: Metadata
  output: Metadata
  sourceFrames: number
  outputFrames: number
}): void {
  if ((options.source.loop ?? 0) !== (options.output.loop ?? 0)) unsafe()
  if (options.sourceFrames === 1) {
    validateStillTiming(options)
    return
  }
  validateAnimatedTiming(options)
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

const RESAMPLE_TIMEOUT_SECONDS = 15

async function resizePixels(options: { source: DecodedImage; pixels: Buffer; target: { width: number; height: number } }) {
  const { source, pixels, target } = options
  if (target.width === source.width && target.height === source.height) return pixels
  try {
    return await sharp(pixels, { raw: { width: source.width, height: source.height, channels: BYTES_PER_PIXEL } })
      .resize(target.width, target.height).raw().timeout({ seconds: RESAMPLE_TIMEOUT_SECONDS }).toBuffer()
  } catch {
    unsafe()
  }
}

type ComparisonPlan = { plan: { delays: number[]; sources: number[] }; target: { width: number; height: number }; identity: boolean }

function resolveComparison(options: { source: DecodedImage; output: DecodedImage; outputPages: number }): ComparisonPlan {
  if (!Array.isArray(options.source.meta.delay)) unsafe()
  if (options.source.meta.delay.length !== (options.source.meta.pages ?? 1)) unsafe()
  const plan = planAnimationResample(options.source.meta.delay)
  if (options.outputPages !== plan.delays.length) unsafe()
  const target = animationTargetSize(options.source.width, options.source.height)
  if (options.output.width !== target.width || options.output.height !== target.height) unsafe()
  const identity = plan.sources.every((candidate, index) => candidate === index) &&
    target.width === options.source.width && target.height === options.source.height
  return { plan, target, identity }
}

// WHY: PNG, GIF and lossless WebP require identical decoded RGBA; JPEG allows global/per-frame similarity plus exact alpha.
// WHY: Resampled or downscaled animations compare on the output timeline with lossy tolerance, never identical RGBA.
// WHY: This is not a proof of provenance.
export async function compareDecodedPixels(options: {
  source: DecodedImage
  output: DecodedImage
  lossless: boolean
  signal: AbortSignal
}): Promise<void> {
  const sourcePages = options.source.meta.pages ?? 1
  const outputPages = options.output.meta.pages ?? 1
  if (sourcePages === 1 && outputPages === 1) {
    await compareStillPixels(options)
    return
  }
  const { plan, target, identity } = resolveComparison({ source: options.source, output: options.output, outputPages })
  if (identity) {
    await compareIdentityPixels({ source: options.source, output: options.output, lossless: options.lossless, signal: options.signal, frames: plan.delays.length })
    return
  }
  await compareResampledPixels({ source: options.source, output: options.output, signal: options.signal, sources: plan.sources, target })
}

async function compareStillPixels(options: {
  source: DecodedImage
  output: DecodedImage
  lossless: boolean
  signal: AbortSignal
}): Promise<void> {
  if (options.source.width !== options.output.width || options.source.height !== options.output.height) unsafe()
  const frameBytes = options.source.width * options.source.height * BYTES_PER_PIXEL
  const sourcePixels = await decodeImageBatch(options.source, { page: 0, pages: 1, signal: options.signal })
  const outputPixels = await decodeImageBatch(options.output, { page: 0, pages: 1, signal: options.signal })
  compareImageFrame({ sourcePixels, outputPixels, frameStart: 0, frameBytes, lossless: options.lossless })
}

async function compareIdentityPixels(options: {
  source: DecodedImage
  output: DecodedImage
  lossless: boolean
  signal: AbortSignal
  frames: number
}): Promise<void> {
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

async function compareResampledPixels(options: {
  source: DecodedImage
  output: DecodedImage
  sources: number[]
  target: { width: number; height: number }
  signal: AbortSignal
}): Promise<void> {
  const frameBytes = options.target.width * options.target.height * BYTES_PER_PIXEL
  for (const [index, sourcePage] of options.sources.entries()) {
    const decoded = await decodeImageBatch(options.source, { page: sourcePage, pages: 1, signal: options.signal })
    const sourcePixels = await resizePixels({ source: options.source, pixels: decoded, target: options.target })
    const outputPixels = await decodeImageBatch(options.output, { page: index, pages: 1, signal: options.signal })
    compareImageFrame({ sourcePixels, outputPixels, frameStart: 0, frameBytes, lossless: false })
  }
}
