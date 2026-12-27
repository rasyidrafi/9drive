import { decodeHeif } from './heif.js'
import sharp from 'sharp'
import { maxImageBytes } from './policy.js'
import type { Asset } from './validate.js'
import { collect, unsafe } from './validate-io.js'
import { runProcess } from './validate-video-process.js'

const signatureBytes = 4
const brandOffset = 8
const maxFrames = 120
const maxPixels = 64_000_000
const decodeSeconds = 100
const rasterHeaders = ['ffd8', '89504e47', '47494638', '52494646', '49492a00', '4d4d002a', '49492b00', '4d4d002b']
const inputOptions = { animated: true, failOn: 'warning' as const, limitInputPixels: maxPixels }

const rasterInput = ['-v', 'error', '-max_alloc', '268435456', '-protocol_whitelist', 'pipe',
  '-format_whitelist', 'bmp_pipe,ico,jpeg2000_pipe,ppm_pipe,pgm_pipe,pbm_pipe,pcx_pipe,qoi_pipe,dds_pipe,tiff_pipe,jpegls_pipe',
  '-codec_whitelist', 'bmp,png,jpeg2000,ppm,pgm,pbm,pcx,qoi,dds,tiff,jpegls', '-threads', '1', '-max_pixels', String(maxPixels), '-i', 'pipe:0']
const rgbaChannels = 4

async function decodeOther(asset: Asset, signal: AbortSignal) {
  const probe = await runProcess({ program: 'ffprobe', assets: [asset], signal, outputLimit: 1024,
    args: [...rasterInput, '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0'] })
  const [width, height] = probe.stdout.trim().split(',').map(Number)
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height > maxPixels) unsafe()
  const pixels = Buffer.alloc(width * height * rgbaChannels)
  let offset = 0
  const result = await runProcess({ program: 'ffmpeg', assets: [asset], signal, outputLimit: pixels.length,
    args: ['-nostdin', '-xerror', ...rasterInput, '-map', '0:v:0', '-frames:v', '1', '-threads:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
    consume: part => { offset += part.copy(pixels, offset) } })
  if (result.stderr.trim() || offset !== pixels.length || result.hashes[0] !== probe.hashes[0]) unsafe()
  return sharp(pixels, { raw: { width, height, channels: rgbaChannels } })
}

// WHY: Only pass raster signatures to Sharp; no SVG, PDF or external resource loaders.
async function raster(asset: Asset, signal: AbortSignal) {
  if (asset.size > maxImageBytes) unsafe()
  const { bytes } = await collect(asset, signal)
  const prefix = bytes.subarray(0, signatureBytes).toString('hex')
  if (bytes.toString('latin1', signatureBytes, brandOffset) === 'ftyp' && bytes.toString('latin1', brandOffset, brandOffset + signatureBytes) === 'heic') {
    const { pixels, width, height } = await decodeHeif({ bytes, mime: 'image/heic', signal })
    return sharp(pixels, { raw: { width, height, channels: 3 } })
  }
  if (rasterHeaders.some(header => prefix.startsWith(header)) || bytes.toString('latin1', signatureBytes, brandOffset) === 'ftyp') {
    return sharp(bytes, inputOptions)
  }
  return await decodeOther(asset, signal)
}

export async function prepareImage(source: Asset, signal: AbortSignal) {
  const image = (await raster(source, signal)).timeout({ seconds: decodeSeconds })
  const meta = await image.metadata()
  const pages = meta.pages ?? 1
  if (pages > maxFrames || meta.width * meta.height > maxPixels) unsafe()
  if (pages === 1) image.autoOrient()
  signal.throwIfAborted()
  return { image: image.toColourspace('srgb'), meta, pages }
}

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
