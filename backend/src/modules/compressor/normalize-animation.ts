import sharp, { type Metadata } from 'sharp'
import { decodeImage, decodeImageBatch, imageBatchSize, type DecodedImage, type RasterInput } from '../compression/validate-image-decode.js'
import { unsafe } from '../compression/validate-io.js'
import { maxBufferedImageBytes } from '../compression/policy.js'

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

async function encodeFrame({ width, height }: DecodedImage, { pixels, delay }: { pixels: Buffer; delay: number }) {
  if (delay > maxDelay) unsafe()
  const encoded = await sharp(pixels, { raw: { width, height, channels: rgba } })
    .webp({ quality: 82, alphaQuality: 100, effort: 6 }).timeout({ seconds: 100 }).toBuffer()
  const header = Buffer.alloc(frameHeader)
  const dimensions = 2 * fieldBytes
  header.writeUIntLE(width - 1, dimensions, fieldBytes)
  header.writeUIntLE(height - 1, dimensions + fieldBytes, fieldBytes)
  header.writeUIntLE(delay, dimensions + 2 * fieldBytes, fieldBytes)
  header.writeUInt8(replaceCanvas, frameFlagsOffset)
  return chunk('ANMF', Buffer.concat([header, framePayload(encoded)]))
}

export async function normalizeAnimation(bytes: RasterInput, { meta, pages, signal }: { meta: Metadata; pages: number; signal: AbortSignal }) {
  const source = await decodeImage({ bytes, expected: meta.format, frames: pages, signal })
  const delays = source.meta.delay
  if (!delays || delays.length !== pages) unsafe()
  const chunks = headers(source)
  let outputBytes = riffHeader + chunks.reduce((total, part) => total + part.length, 0)
  const frameBytes = source.width * source.height * rgba
  const batchSize = imageBatchSize(source.width, source.height)
  for (let page = 0; page < pages; page += batchSize) {
    const count = Math.min(batchSize, pages - page)
    const pixels = await decodeImageBatch(source, { page, pages: count, signal })
    for (let index = 0; index < count; index++) {
      signal.throwIfAborted()
      const frame = await encodeFrame(source, { pixels: pixels.subarray(index * frameBytes, (index + 1) * frameBytes), delay: delays[page + index] })
      outputBytes += frame.length
      if (BigInt(outputBytes) > maxBufferedImageBytes) throw Object.assign(new Error('Animation too large'), { code: 'RESOURCE_LIMIT_EXCEEDED' })
      chunks.push(frame)
    }
  }
  return chunk('RIFF', Buffer.concat([Buffer.from('WEBP'), ...chunks]))
}
