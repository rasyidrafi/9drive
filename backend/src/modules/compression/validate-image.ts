import { maxBufferedImageBytes } from './policy.js'
import { compareHeif } from './heif.js'
import { parseGif } from './validate-image-gif.js'
import { parseJpeg } from './validate-image-jpeg.js'
import { parsePng } from './validate-image-png.js'
import { parseWebp } from './validate-image-webp.js'
import { decodeImage } from './validate-image-decode.js'
import {
  compareDecodedPixels,
  validateAnimationShape,
  validateEquivalentMetadata,
  validateMetadataPresence,
} from './validate-image-metadata.js'
import { collect, unsafe } from './validate-io.js'
import type { Asset } from './validate.js'
import type { Density, ImageFacts, ImageFormat } from './validate-image-types.js'

const HEIF_MIME_TYPES = ['image/heic', 'image/heif', 'image/avif']
const NO_IMAGE_FACTS: ImageFacts = { exif: false, icc: false, xmp: false }

type SourceImageState = {
  frames: number
  density: Density | undefined
  lossless: boolean
  facts: ImageFacts
}
type ValidateImageOptions = {
  source: Asset
  output: Asset
  expectedHash: string
  signal: AbortSignal
}

function detectImageFormat(mimeType: string): ImageFormat {
  switch (mimeType) {
    case 'image/jpeg':
      return 'jpeg'
    case 'image/png':
      return 'png'
    case 'image/gif':
      return 'gif'
    case 'image/webp':
      return 'webp'
    default:
      return unsafe()
  }
}

function parseSourceImage(format: ImageFormat, bytes: Buffer): SourceImageState {
  if (format === 'png') {
    const facts = parsePng(bytes)
    return { frames: 1, density: facts.density, lossless: true, facts }
  }
  if (format === 'jpeg') {
    return { frames: 1, density: undefined, lossless: false, facts: parseJpeg(bytes) }
  }
  if (format === 'gif') {
    return { frames: parseGif(bytes), density: undefined, lossless: true, facts: NO_IMAGE_FACTS }
  }
  const facts = parseWebp(bytes)
  return { frames: facts.frames, density: undefined, lossless: facts.lossless, facts }
}

async function validateHeifImage(options: ValidateImageOptions): Promise<void> {
  const original = await collect(options.source, options.signal)
  const candidate = await collect(options.output, options.signal)
  if (candidate.hash !== options.expectedHash || parseWebp(candidate.bytes).frames !== 1) unsafe()
  await compareHeif({ bytes: original.bytes, mime: options.source.mimeType, signal: options.signal }, candidate.bytes)
}

export async function validateImage(options: ValidateImageOptions): Promise<void> {
  const { source, output, expectedHash, signal } = options
  if (source.size > maxBufferedImageBytes || output.size > maxBufferedImageBytes || output.mimeType !== 'image/webp') unsafe()
  if (HEIF_MIME_TYPES.includes(source.mimeType)) {
    await validateHeifImage(options)
    return
  }
  const format = detectImageFormat(source.mimeType)
  const original = await collect(source, signal)
  const candidate = await collect(output, signal)
  if (candidate.hash !== expectedHash) unsafe()
  const sourceState = parseSourceImage(format, original.bytes)
  const outputFacts = parseWebp(candidate.bytes)
  const sourceDecoded = await decodeImage({ bytes: original.bytes, expected: format, frames: sourceState.frames, signal })
  const outputDecoded = await decodeImage({ bytes: candidate.bytes, expected: 'webp', frames: outputFacts.frames, signal })
  validateMetadataPresence(sourceDecoded.meta, sourceState.facts)
  validateMetadataPresence(outputDecoded.meta, outputFacts)
  validateAnimationShape({
    source: sourceDecoded.meta,
    output: outputDecoded.meta,
    sourceFrames: sourceState.frames,
    outputFrames: outputFacts.frames,
  })
  validateEquivalentMetadata({ source: sourceDecoded.meta, output: outputDecoded.meta, density: sourceState.density })
  await compareDecodedPixels({
    source: sourceDecoded,
    output: outputDecoded,
    frames: sourceState.frames,
    lossless: sourceState.lossless,
    signal,
  })
}
