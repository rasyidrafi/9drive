import type { Asset } from './validate.js'
import { prepareImage } from './normalize-image.js'
import { verifyMovie } from './normalize-video.js'
import { collect, unsafe } from './validate-io.js'
import { decodeImage } from './validate-image-decode.js'
import { compareDecodedPixels, validateAnimationShape } from './validate-image-metadata.js'
import { parseWebp } from './validate-image-webp.js'

type Validation = { source: Asset; output: Asset; expectedHash: string; signal: AbortSignal }

const brandOffset = 4
const brandEnd = 12
function inspect(bytes: Buffer, { mime, webp }: { mime: string; webp: boolean }) {
  if (!webp && mime === 'image/avif' && bytes.toString('latin1', brandOffset, brandEnd) === 'ftypavif') return 'heif'
  if (webp && mime === 'image/webp') { parseWebp(bytes); return 'webp' }
  return unsafe()
}

async function verifyImage({ source, output, expectedHash, signal }: Validation) {
  const { image, meta, pages } = await prepareImage(source, signal)
  const { bytes, hash } = await collect(output, signal)
  if (hash !== expectedHash) unsafe()
  const expected = inspect(bytes, { mime: output.mimeType, webp: pages > 1 || meta.hasAlpha })
  const candidate = await decodeImage({ bytes, expected, frames: pages, signal })
  const { data: pixels, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  if (info.width !== candidate.meta.width || info.height !== candidate.meta.height || pixels.length !== candidate.pixels.length) unsafe()
  if (pages > 1) validateAnimationShape({ source: meta, output: candidate.meta, sourceFrames: pages, outputFrames: pages })
  compareDecodedPixels({ source: { pixels, meta }, output: candidate, frames: pages, lossless: false })
}

export async function validateNormalized(options: Validation) {
  if (options.source.mimeType.startsWith('image/')) return await verifyImage(options)
  if (!options.source.mimeType.startsWith('video/') || options.output.mimeType !== 'video/webm') unsafe()
  await verifyMovie(options)
}
