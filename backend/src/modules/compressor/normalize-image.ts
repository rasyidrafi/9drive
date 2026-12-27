import { prepareImage } from '../compression/raster-source.js'
import type { Asset } from '../compression/validate.js'

export async function normalizeImage(source: Asset, signal: AbortSignal) {
  const { image, meta, pages } = await prepareImage(source, signal)
  // WHY: Lossy AVIF can quantize alpha; WebP supports exact alpha alongside lossy colour.
  if (pages > 1 || meta.hasAlpha) {
    const bytes = await image.webp({ quality: 82, alphaQuality: 100, effort: 6, loop: meta.loop, delay: meta.delay }).toBuffer()
    return { bytes, mime: 'image/webp' as const }
  }
  const bytes = await image.avif({ quality: 55, effort: 5, chromaSubsampling: '4:4:4' }).toBuffer()
  return { bytes, mime: 'image/avif' as const }
}
