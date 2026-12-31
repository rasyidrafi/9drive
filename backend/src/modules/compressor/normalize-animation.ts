import sharp, { type Metadata } from 'sharp'
import { decodeImage, decodeImageBatch, imageBatchSize, type DecodedImage, type RasterInput } from '../compression/validate-image-decode.js'
import { unsafe } from '../compression/validate-io.js'
import { maxBufferedImageBytes, acceptsOutputSize } from '../compression/policy.js'

const tagBytes = 4
const chunkHeader = 8
const riffHeader = 12
const fieldBytes = 3
const canvasHeader = 10
const animationHeader = 6
const frameHeader = 16
const frameFlagsOffset = 15
const maxDelay = 0xffffff
const maxLoop = 65535
const rgba = 4
const animationFlag = 0x02
const alphaFlag = 0x10
const replaceCanvas = 2
const initialQuality = 82
const mediumQuality = 64
const lowQuality = 48
const minimumQuality = 36
const qualitySteps = [initialQuality, mediumQuality, lowQuality, minimumQuality]
const imageTags = new Set(['ALPH', 'VP8 ', 'VP8L'])

function chunk(tag: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(chunkHeader)
  header.write(tag, 0, 'ascii')
  header.writeUInt32LE(payload.length, tagBytes)
  return Buffer.concat([header, payload, Buffer.alloc(payload.length % 2)])
}

function framePayload(encoded: Buffer): Buffer {
  if (encoded.toString('ascii', 0, tagBytes) !== 'RIFF' || encoded.toString('ascii', chunkHeader, riffHeader) !== 'WEBP' ||
      encoded.readUInt32LE(tagBytes) + chunkHeader !== encoded.length) unsafe()
  const parts: Buffer[] = []
  let offset = riffHeader
  while (offset < encoded.length) {
    if (offset + chunkHeader > encoded.length) unsafe()
    const tag = encoded.toString('ascii', offset, offset + tagBytes)
    const size = encoded.readUInt32LE(offset + tagBytes)
    const end = offset + chunkHeader + size + size % 2
    if (end > encoded.length) unsafe()
    if (imageTags.has(tag)) parts.push(encoded.subarray(offset, end))
    offset = end
  }
  if (!parts.length) unsafe()
  return Buffer.concat(parts)
}

function headers({ width, height, meta }: DecodedImage) {
  const loop = meta.loop ?? 0
  if (!Number.isInteger(loop) || loop < 0 || loop > maxLoop) unsafe()
  const canvas = Buffer.alloc(canvasHeader)
  canvas[0] = animationFlag | (meta.hasAlpha ? alphaFlag : 0)
  canvas.writeUIntLE(width - 1, tagBytes, fieldBytes)
  canvas.writeUIntLE(height - 1, tagBytes + fieldBytes, fieldBytes)
  const anim = Buffer.alloc(animationHeader)
  anim.writeUInt16LE(loop, tagBytes)
  return [chunk('VP8X', canvas), chunk('ANIM', anim)]
}

async function encodeFrame({ width, height }: DecodedImage, { pixels, delay, quality }: { pixels: Buffer; delay: number; quality: number }) {
  if (delay > maxDelay) unsafe()
  const encoded = await sharp(pixels, { raw: { width, height, channels: rgba } })
    .webp({ quality, alphaQuality: 100, effort: 6 }).timeout({ seconds: 100 }).toBuffer()
  const header = Buffer.alloc(frameHeader)
  const dimensions = 2 * fieldBytes
  header.writeUIntLE(width - 1, dimensions, fieldBytes)
  header.writeUIntLE(height - 1, dimensions + fieldBytes, fieldBytes)
  header.writeUIntLE(delay, dimensions + 2 * fieldBytes, fieldBytes)
  header.writeUInt8(replaceCanvas, frameFlagsOffset)
  return chunk('ANMF', Buffer.concat([header, framePayload(encoded)]))
}

type AnimationPass = { sourceBytes: bigint; pages: number; signal: AbortSignal; quality: number; delays: number[] }

async function encodeAnimation(source: DecodedImage, { sourceBytes, pages, signal, quality, delays }: AnimationPass) {
  const chunks = headers(source)
  let outputBytes = riffHeader + chunks.reduce((total, part) => total + part.length, 0)
  const frameBytes = source.width * source.height * rgba
  const batchSize = imageBatchSize(source.width, source.height)
  for (let page = 0; page < pages; page += batchSize) {
    const count = Math.min(batchSize, pages - page)
    const pixels = await decodeImageBatch(source, { page, pages: count, signal })
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted()
      const frame = await encodeFrame(source, { pixels: pixels.subarray(index * frameBytes, (index + 1) * frameBytes), delay: delays[page + index], quality })
      outputBytes += frame.length
      if (!acceptsOutputSize({ task: 'image.compress', input: sourceBytes, output: BigInt(outputBytes) }) || BigInt(outputBytes) > maxBufferedImageBytes) return null
      chunks.push(frame)
    }
  }
  return chunk('RIFF', Buffer.concat([Buffer.from('WEBP'), ...chunks]))
}

// WHY: A previously compressed WebP can grow at the default quality. Stop each pass when
// WHY: its prefix already exceeds the target. The selected result still needs full pixel verification.
export async function normalizeAnimation(bytes: RasterInput, options: { meta: Metadata; pages: number; signal: AbortSignal; sourceBytes: bigint }) {
  const { meta, pages, signal, sourceBytes } = options
  const source = await decodeImage({ bytes, expected: meta.format, frames: pages, signal })
  const delays = source.meta.delay
  if (!delays || delays.length !== pages) unsafe()
  for (const quality of qualitySteps) {
    signal.throwIfAborted()
    const result = await encodeAnimation(source, { sourceBytes, pages, signal, quality, delays })
    if (result) return result
  }
  return null
}
