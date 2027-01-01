import { parsePng } from './validate-image-png.js'
import { identifyMedia } from '../verification/identify.js'
import { animationDurationMs, maxRasterPixels, withinAnimationBudget, withinRasterBudget } from './raster-budget.js'
import { decodeHeif } from './heif.js'
import sharp, { type Metadata } from 'sharp'
import { maxBufferedImageBytes, maxImageInputBytes } from './policy.js'
import type { Asset } from './validate.js'
import { collect, unsafe } from './validate-io.js'
import { runProcess } from './validate-video-process.js'

const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex')
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')

// WHY: Reconstruct only the fixed PNG terminator. Require the complete chunk
// WHY: sequence, CRCs and strict pixel decode for both encoding and verification.
function decodeBytes(bytes: Buffer) {
  if (!bytes.subarray(0, pngHeader.length).equals(pngHeader) || bytes.subarray(-pngEnd.length).equals(pngEnd)) return bytes
  const complete = Buffer.concat([bytes, pngEnd])
  parsePng(complete)
  return complete
}

const signatureBytes = 4
const brandOffset = 8
const decodeSeconds = 100
const rasterHeaders = ['ffd8', '89504e47', '47494638', '52494646', '49492a00', '4d4d002a', '49492b00', '4d4d002b']
const inputOptions = { animated: true, failOn: 'warning' as const, limitInputPixels: false as const }

const rasterInput = ['-v', 'error', '-max_alloc', '268435456', '-protocol_whitelist', 'pipe',
  '-format_whitelist', 'bmp_pipe,ico,jpeg2000_pipe,ppm_pipe,pgm_pipe,pbm_pipe,pcx_pipe,qoi_pipe,dds_pipe,tiff_pipe,jpegls_pipe',
  '-codec_whitelist', 'bmp,png,jpeg2000,ppm,pgm,pbm,pcx,qoi,dds,tiff,jpegls', '-threads', '1', '-max_pixels', String(maxRasterPixels), '-i', 'pipe:0']
const rgbaChannels = 4

async function decodeOther(asset: Asset, signal: AbortSignal) {
  const probe = await runProcess({ program: 'ffprobe', assets: [asset], signal, outputLimit: 1024,
    args: [...rasterInput, '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0'] })
  const [width, height] = probe.stdout.trim().split(',').map(Number)
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || width * height > maxRasterPixels) unsafe()
  const pixels = Buffer.alloc(width * height * rgbaChannels)
  let offset = 0
  const result = await runProcess({ program: 'ffmpeg', assets: [asset], signal, outputLimit: pixels.length,
    args: ['-nostdin', '-xerror', ...rasterInput, '-map', '0:v:0', '-frames:v', '1', '-threads:v', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
    consume: part => { offset += part.copy(pixels, offset) } })
  if (result.stderr.trim() || offset !== pixels.length || result.hashes[0] !== probe.hashes[0]) unsafe()
  return sharp(pixels, { raw: { width, height, channels: rgbaChannels } })
}

// WHY: Decode large downloads by private scratch path. Never materialize an unbounded input
// WHY: buffer, trust a client path or let a filename select a foreign document loader.
const fileFormats = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff'])

async function largeRaster(asset: Asset, signal: AbortSignal) {
  if (asset.size > maxImageInputBytes || asset.scratchPath === undefined || asset.scratchPath === '') unsafe()
  const identity = await identifyMedia(asset, signal)
  if (identity.format === 'bmp') return { image: await decodeOther(asset, signal), bytes: undefined }
  if (identity.kind !== 'image' || !fileFormats.has(identity.format)) {
    throw Object.assign(new Error('Image exceeds the buffer budget'), { code: 'RESOURCE_LIMIT_EXCEEDED' })
  }
  const image = sharp(asset.scratchPath, { ...inputOptions, sequentialRead: true })
  return { image, bytes: asset.scratchPath }
}

// WHY: Only pass raster signatures to Sharp; no SVG, PDF or external resource loaders.
async function raster(asset: Asset, signal: AbortSignal) {
  if (asset.size > maxBufferedImageBytes) return await largeRaster(asset, signal)
  const bytes = decodeBytes((await collect(asset, signal)).bytes)
  const prefix = bytes.subarray(0, signatureBytes).toString('hex')
  if (bytes.toString('latin1', signatureBytes, brandOffset) === 'ftyp' && bytes.toString('latin1', brandOffset, brandOffset + signatureBytes) === 'heic') {
    const { pixels, width, height } = await decodeHeif({ bytes, mime: 'image/heic', signal })
    return { image: sharp(pixels, { raw: { width, height, channels: 3 } }), bytes: undefined }
  }
  if (rasterHeaders.some(header => prefix.startsWith(header)) || bytes.toString('latin1', signatureBytes, brandOffset) === 'ftyp') {
    return { image: sharp(bytes, inputOptions), bytes }
  }
  return { image: await decodeOther(asset, signal), bytes: undefined }
}

function checkRasterSize(meta: Metadata, pages: number) {
  if (!Number.isInteger(pages) || pages < 1 || !meta.width || !meta.height) unsafe()
  const width = meta.width
  const height = meta.pageHeight ?? meta.height
  if (pages === 1) {
    if (!withinRasterBudget(width * height, pages)) {
      throw Object.assign(new Error('Raster budget exceeded'), { code: 'RESOURCE_LIMIT_EXCEEDED' })
    }
    return
  }
  const durationMs = animationDurationMs(meta.delay)
  if (durationMs === undefined || !withinAnimationBudget({ width, height, frames: pages, durationMs })) {
    throw Object.assign(new Error('Raster budget exceeded'), { code: 'RESOURCE_LIMIT_EXCEEDED' })
  }
}

export async function prepareImage(source: Asset, signal: AbortSignal) {
  const rasterSource = await raster(source, signal)
  const image = rasterSource.image.timeout({ seconds: decodeSeconds })
  const meta = await image.metadata()
  const pages = meta.pages ?? 1
  checkRasterSize(meta, pages)
  if (pages > 1 && (rasterSource.bytes === undefined || !['gif', 'webp'].includes(meta.format) || meta.height !== (meta.pageHeight ?? 0) * pages)) unsafe()
  if (pages === 1) image.autoOrient()
  signal.throwIfAborted()
  return { image: image.toColourspace('srgb'), meta, pages, bytes: rasterSource.bytes }
}
