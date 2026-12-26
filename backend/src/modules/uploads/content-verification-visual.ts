import type { File } from '@prisma/client'
import { abortable } from '../renditions/source-provider.js'

const MAX_IMAGE_BYTES = 8_388_608
const MAX_INPUT_PIXELS = 20_000_000
const SHARP_TIMEOUT_SECONDS = 2
const WIDTH = 9
const HEIGHT = 8
const HEX_RADIX = 16
const HASH_HEX_LENGTH = 16
const ZERO = 0n
const ONE = 1n

export function imageBuffer({ mimeType, sizeBytes }: Pick<File, 'mimeType' | 'sizeBytes'>): Buffer | undefined {
  if (!mimeType.toLowerCase().startsWith('image/') || sizeBytes <= ZERO || sizeBytes > BigInt(MAX_IMAGE_BYTES)) return undefined
  return Buffer.alloc(Number(sizeBytes))
}

function differenceHash(pixels: Buffer): string | null {
  if (pixels.length !== WIDTH * HEIGHT) return null
  let hash = ZERO
  for (let row = 0; row < HEIGHT; row++) {
    for (let col = 0; col < WIDTH - 1; col++) {
      const left = row * WIDTH + col
      hash = (hash << ONE) | (pixels.readUInt8(left) > pixels.readUInt8(left + 1) ? ONE : ZERO)
    }
  }
  return hash.toString(HEX_RADIX).padStart(HASH_HEX_LENGTH, '0')
}

async function sampleImage(image: Buffer): Promise<Buffer> {
  const { default: sharp } = await import('sharp')
  return await sharp(image, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1, failOn: 'warning' })
    .autoOrient().resize(WIDTH, HEIGHT, { fit: 'fill' }).flatten({ background: '#fff' }).greyscale().toColourspace('b-w')
    .timeout({ seconds: SHARP_TIMEOUT_SECONDS }).raw().toBuffer()
}

export async function visualHash(image: Buffer | undefined, signal: AbortSignal): Promise<string | null> {
  if (!image) return null
  try {
    return differenceHash(await abortable(signal, { work: () => sampleImage(image) }))
  } catch {
    signal.throwIfAborted()
    return null
  }
}
