import { extractCaptureDate } from '../files/capture-date.js'

const imageBrands = new Map([
  ['avif', 'image/avif'], ['avis', 'image/avif'], ['heic', 'image/heic'], ['heix', 'image/heic'],
  ['mif1', 'image/heif'], ['msf1', 'image/heif'],
])

// File.type is often empty for camera formats. Only infer known ISO BMFF
// image brands, never trust an extension to turn an arbitrary upload into media.
export function uploadMimeType(declared: string, bytes: Buffer) {
  if (declared && declared !== 'application/octet-stream') return declared
  if (bytes.length >= 16 && bytes.toString('latin1', 4, 8) === 'ftyp') {
    const brand = imageBrands.get(bytes.toString('latin1', 8, 12))
    if (brand) return brand
  }
  return 'application/octet-stream'
}

// Multipart uploads already have the source in memory. Index once before
// publishing the row so new photos appear in the right place on the first page.
export async function uploadCaptureFields(mimeType: string, bytes: Buffer) {
  if (bytes.length > 16 * 1024 * 1024 || !/^image\/(jpeg|webp|png|heic|heif|avif)$/i.test(mimeType)) return {}
  const capturedAt = await extractCaptureDate(bytes).catch(() => null)
  return capturedAt ? { capturedAt, galleryAt: capturedAt, mediaIndexedAt: new Date() } : { mediaIndexedAt: new Date() }
}
