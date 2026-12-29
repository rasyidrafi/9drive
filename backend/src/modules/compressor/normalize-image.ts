import { prepareImage } from '../compression/raster-source.js'
import { normalizeAnimation } from './normalize-animation.js'
import { unsafe } from '../compression/validate-io.js'
import type { Asset } from '../compression/validate.js'

export async function normalizeImage(source: Asset, signal: AbortSignal) {
  const { image, meta, pages, bytes: sourceBytes } = await prepareImage(source, signal)
  if (pages > 1) {
    if (sourceBytes === undefined) unsafe()
    return { bytes: await normalizeAnimation(sourceBytes, { meta, pages, signal, sourceBytes: source.size }), mime: 'image/webp' as const }
  }
  // WHY: Lossy AVIF can quantize alpha; WebP supports exact alpha alongside lossy colour.
  if (meta.hasAlpha) {
    const bytes = await image.webp({ quality: 82, alphaQuality: 100, effort: 6, loop: meta.loop, delay: meta.delay }).toBuffer()
    return { bytes, mime: 'image/webp' as const }
  }
  const bytes = await image.avif({ quality: 55, effort: 5, chromaSubsampling: '4:4:4' }).toBuffer()
  return { bytes, mime: 'image/avif' as const }
}
