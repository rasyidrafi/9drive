import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { parseWebp } from '../compression/validate-image-webp.js'
import { withinRasterBudget } from '../compression/raster-budget.js'
import { EXTENDED, FIELD_BYTES, RIFF, webpFrameInput, type WebpFrameInput } from '../media-frames/webp-frame-input.js'
import { runRecoveryDecoder } from './sandbox.js'

const maxFramePixels = 16_000_000
const maxFrameReport = 4096
const frameBytes = 4
const sizeFromEnd = -2
const canvasOffset = RIFF.bodyOffset + RIFF.headerBytes

function readFrames(bytes: Buffer) {
  const frames: WebpFrameInput[] = []
  try { parseWebp(bytes, frames) } catch { return null }
  if (!frames.length) return null
  const width = bytes.readUIntLE(canvasOffset + EXTENDED.width, FIELD_BYTES) + 1
  const height = bytes.readUIntLE(canvasOffset + EXTENDED.height, FIELD_BYTES) + 1
  if (!withinRasterBudget(width * height, frames.length) || width * height > maxFramePixels) {
    throw new Error('DECODE_BUDGET_EXCEEDED')
  }
  return frames
}

// WHY: The sandbox's still WebP decoder cannot read an animated RIFF directly. Decode every
// WHY: validated tile separately and preserve the original placement, timing and blend bytes.
async function decodeFrame(frame: WebpFrameInput, signal: AbortSignal) {
  const bytes = webpFrameInput(frame)
  const asset = { size: BigInt(bytes.length), mimeType: 'image/webp',
    open: () => Promise.resolve(Readable.from([bytes])) }
  const report = await runRecoveryDecoder({ program: 'ffmpeg', asset, signal, outputLimit: maxFrameReport,
    args: ['-nostdin', '-xerror', '-err_detect', 'explode', '-format_whitelist', 'webp_pipe', '-codec_whitelist', 'webp',
      '-max_streams', '1', '-threads', '1', '-max_pixels', String(maxFramePixels), '-f', 'webp_pipe', '-c:v', 'webp',
      '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn', '-threads:v', '1', '-pix_fmt', 'rgba',
      '-f', 'framehash', '-hash', 'sha256', 'pipe:1'] })
  const lines = report.stdout.trim().split('\n')
  const frames = lines.filter(line => !line.startsWith('#'))
  const hash = frames.at(0)?.split(',').map(value => value.trim())
  const digest = hash?.at(-1)
  if (report.digest !== createHash('sha256').update(bytes).digest('hex') || frames.length !== 1 ||
    !lines.includes(`#dimensions 0: ${frame.width}x${frame.height}`) ||
    hash?.at(sizeFromEnd) !== String(frame.width * frame.height * frameBytes) || digest === undefined || !/^[a-f0-9]{64}$/.test(digest)) {
    throw new Error('VALIDATION_FAILED')
  }
  return digest
}

export async function decodeWebpAnimation(bytes: Buffer, signal: AbortSignal) {
  const frames = readFrames(bytes)
  if (!frames) return null
  const aggregate = createHash('sha256')
  for (const frame of frames) {
    signal.throwIfAborted()
    aggregate.update(await decodeFrame(frame, signal))
  }
  return { pixels: aggregate.digest('hex'), input: createHash('sha256').update(bytes).digest('hex') }
}
