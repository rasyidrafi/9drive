import { maxBufferedImageBytes } from './policy.js'
import type { Asset } from './validate.js'
import { prepareImage } from './raster-source.js'
import { verifyMovie } from './validate-normalized-movie.js'
import { collect, unsafe } from './validate-io.js'
import { decodeImage, decodeImageBatch } from './validate-image-decode.js'
import { compareDecodedPixels, compareImageFrame, validateAnimationShape } from './validate-image-metadata.js'
import { parseWebp } from './validate-image-webp.js'

type Validation = { source: Asset; output: Asset; expectedHash: string; signal: AbortSignal }

const brandOffset = 4
const brandEnd = 12
function inspect(bytes: Buffer, mime: string) {
  if (mime === 'image/avif' && bytes.toString('latin1', brandOffset, brandEnd) === 'ftypavif') return 'heif'
  if (mime === 'image/webp') { parseWebp(bytes); return 'webp' }
  return unsafe()
}

async function verifyImage({ source, output, expectedHash, signal }: Validation) {
  if (output.size > maxBufferedImageBytes) unsafe()
  const { image, meta, pages, bytes: sourceBytes } = await prepareImage(source, signal)
  const { bytes, hash } = await collect(output, signal)
  if (hash !== expectedHash) unsafe()
  const expected = inspect(bytes, output.mimeType)
  if (pages > 1 && expected !== 'webp') unsafe()
  const candidate = await decodeImage({ bytes, expected, frames: pages, signal })
  if (pages > 1) {
    if (sourceBytes === undefined) unsafe()
    const original = await decodeImage({ bytes: sourceBytes, expected: meta.format, frames: pages, signal })
    validateAnimationShape({ source: meta, output: candidate.meta, sourceFrames: pages, outputFrames: pages })
    await compareDecodedPixels({ source: original, output: candidate, frames: pages, lossless: false, signal })
  } else {
    const { data: pixels, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    if (info.width !== candidate.width || info.height !== candidate.height) unsafe()
    const outputPixels = await decodeImageBatch(candidate, { page: 0, pages: 1, signal })
    if (pixels.length !== outputPixels.length) unsafe()
    compareImageFrame({ sourcePixels: pixels, outputPixels, frameStart: 0, frameBytes: pixels.length, lossless: false })
  }
}

export async function validateNormalized(options: Validation) {
  if (options.source.mimeType.startsWith('image/')) return await verifyImage(options)
  if (!options.source.mimeType.startsWith('video/') || !['video/webm', 'video/mp4'].includes(options.output.mimeType)) unsafe()
  await verifyMovie(options)
}
