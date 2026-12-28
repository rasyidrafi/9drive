import sharp from 'sharp'
import { mediaDimensions } from './dimensions.js'
import { MAX_INPUT_PIXELS } from './still.js'

const rasterMagic = /^(ffd8ff|89504e470d0a1a0a|474946383761|474946383961|52494646[0-9a-f]{8}57454250|[0-9a-f]{8}66747970)/
const rasterPrefixBytes = 12
const exifTranspose = 5
const exifRotate270 = 8

export async function imageDimensions(input: Buffer) {
  // WHY: Never invoke SVG or other delegated loaders based on an untrusted MIME type.
  if (!rasterMagic.test(input.toString('hex', 0, rasterPrefixBytes))) return undefined
  try {
    const { width, height, pageHeight, orientation = 1 } = await sharp(input, { pages: 1, limitInputPixels: MAX_INPUT_PIXELS }).metadata()
    const frameHeight = pageHeight ?? height
    const swapsAxes = orientation >= exifTranspose && orientation <= exifRotate270
    return swapsAxes ? mediaDimensions(frameHeight, width) : mediaDimensions(width, frameHeight)
  } catch {
    return undefined
  }
}
