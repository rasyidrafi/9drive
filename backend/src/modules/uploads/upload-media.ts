import { animationDelaysMs } from '../media-frames/animation-timing.js'
import { imageDimensions } from '../media-frames/image-dimensions.js'
import { extractCaptureDate } from '../files/capture-date.js'

const imageBrands = new Map([
  ['avif', 'image/avif'],
  ['avis', 'image/avif'],
  ['heic', 'image/heic'],
  ['heix', 'image/heic'],
  ['mif1', 'image/heif'],
  ['msf1', 'image/heif'],
])
const GENERIC_MIME_TYPE = 'application/octet-stream'
const BMFF_HEADER_BYTES = 16
const BMFF_TYPE_OFFSET = 4
const BMFF_BRAND_OFFSET = 8
const BMFF_BRAND_END = 12
const CAPTURE_INDEX_MAX_MIB = 16
const MIB_BYTES = 1_048_576
const CAPTURE_INDEX_MAX_BYTES = CAPTURE_INDEX_MAX_MIB * MIB_BYTES

/* WHY: File.type is often empty for camera formats. Only infer known ISO BMFF
   image brands, never trust an extension to turn an arbitrary upload into media. */
export function uploadMimeType(declared: string, bytes: Buffer) {
  if (declared !== '' && declared !== GENERIC_MIME_TYPE) return declared
  if (
    bytes.length >= BMFF_HEADER_BYTES &&
    bytes.toString('latin1', BMFF_TYPE_OFFSET, BMFF_BRAND_OFFSET) === 'ftyp'
  ) {
    return (
      imageBrands.get(bytes.toString('latin1', BMFF_BRAND_OFFSET, BMFF_BRAND_END)) ??
      GENERIC_MIME_TYPE
    )
  }
  return GENERIC_MIME_TYPE
}

/* WHY: Multipart uploads already have the source in memory. Index once before
   publishing the row so new photos appear in the right place on the first page. */
export async function uploadCaptureFields(mimeType: string, bytes: Buffer) {
  if (
    bytes.length > CAPTURE_INDEX_MAX_BYTES ||
    !/^image\/(jpeg|webp|gif|png|heic|heif|avif)$/i.test(mimeType)
  )
    return {}
  const capturedAt = await extractCaptureDate(bytes).catch(() => null)
  const dimensions = await imageDimensions(bytes)
  return {
    ...(capturedAt ? { capturedAt, galleryAt: capturedAt } : {}),
    ...(dimensions ? { mediaWidth: dimensions.width, mediaHeight: dimensions.height } : {}),
    animationDelaysMs: await animationDelaysMs(mimeType, bytes),
    mediaIndexedAt: new Date(),
  }
}
