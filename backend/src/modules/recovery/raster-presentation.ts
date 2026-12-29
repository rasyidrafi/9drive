import type { VerifiedOutputOptions } from './verified-output.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { inflateSync } from 'node:zlib'
import { collect } from '../compression/validate-io.js'
import type { Asset } from '../compression/validate.js'
import { proveBaselineJpeg } from './jpeg-proof.js'
import { runRecoveryDecoder } from './sandbox.js'
import { appendRasterTerminal, eoi, iend } from './raster-terminal.js'

const MAX_SOURCE = 16_777_216n
const MAX_PIXELS = 16_000_000
const MAX_INFLATED = 67_108_864
const EMPTY = 0n
const ONE = 1n
const WORD = 4
const BYTE_BITS = 8
const CHUNK_OVERHEAD = 12
const HEADER_LENGTH = 13
const PHYSICAL_LENGTH = 9
const CRC_INITIAL = 0xffffffff
const CRC_POLYNOMIAL = 0xedb88320
const RGBA_CHANNELS = 4
const MAX_FILTER = 4
const PRIVATE_MODE = 0o600
const GRAYSCALE_ALPHA = 4
const RGB = 2
const RGBA = 6
const RGB_CHANNELS = 3
const DEPTH_8 = 8
const DEPTH_16 = 16
const CHANNELS = new Map([[0, 1], [RGB, RGB_CHANNELS], [GRAYSCALE_ALPHA, 2], [RGBA, RGBA_CHANNELS]])
const SUPPORTED_DEPTHS = new Set([DEPTH_8, DEPTH_16])
const signature = Buffer.from('89504e470d0a1a0a', 'hex')

type Dimensions = { width: number; height: number; rowBytes: number }
type Chunk = { type: string; data: Buffer; next: number }

function crc32(data: Buffer): number {
  let crc = CRC_INITIAL
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < BYTE_BITS; bit++) crc = (crc >>> 1) ^ (CRC_POLYNOMIAL & -(crc & 1))
  }
  return (crc ^ CRC_INITIAL) >>> 0
}

function readChunk(bytes: Buffer, offset: number): Chunk | null {
  if (bytes.length - offset < CHUNK_OVERHEAD) return null
  const length = bytes.readUInt32BE(offset)
  if (length > bytes.length - offset - CHUNK_OVERHEAD) return null
  const typeOffset = offset + WORD
  const dataOffset = typeOffset + WORD
  const end = dataOffset + length
  if (crc32(bytes.subarray(typeOffset, end)) !== bytes.readUInt32BE(end)) return null
  return { type: bytes.toString('ascii', typeOffset, dataOffset), data: bytes.subarray(dataOffset, end), next: end + WORD }
}

function validHeaderEncoding(data: Buffer): boolean {
  return SUPPORTED_DEPTHS.has(data[8]) && data[10] === 0 && data[11] === 0 && data[12] === 0
}

function header(chunk: Chunk): Dimensions | null {
  const { type, data } = chunk
  if (type !== 'IHDR' || data.length !== HEADER_LENGTH) return null
  const width = data.readUInt32BE(0)
  const height = data.readUInt32BE(WORD)
  const depth = data[8]
  const channels = CHANNELS.get(data[9])
  if (!width || !height || channels === undefined || !validHeaderEncoding(data)) return null
  if (width * height > MAX_PIXELS) throw new Error('DECODE_BUDGET_EXCEEDED')
  return { width, height, rowBytes: width * channels * (depth / BYTE_BITS) }
}

function validPhysical(data: Buffer): boolean {
  return data.length === PHYSICAL_LENGTH && data[8] <= 1 && data.readUInt32BE(0) > 0 && data.readUInt32BE(WORD) > 0
}

function consumedInput(engine: unknown, inputLength: number): boolean {
  return typeof engine === 'object' && engine !== null && 'bytesWritten' in engine && engine.bytesWritten === inputLength
}

function inflatedBuffer(result: unknown, options: { inputLength: number; expected: number }): Buffer | null {
  const { inputLength, expected } = options
  if (typeof result !== 'object' || result === null || !('engine' in result) || !('buffer' in result)) return null
  const { engine, buffer } = result
  if (!consumedInput(engine, inputLength) || !Buffer.isBuffer(buffer)) return null
  if (buffer.length !== expected) return null
  return buffer
}

function validInflated(compressed: Buffer[], dimensions: Dimensions): boolean {
  const { height, rowBytes } = dimensions
  const expected = (rowBytes + 1) * height
  if (expected > MAX_INFLATED) throw new Error('DECODE_BUDGET_EXCEEDED')
  try {
    const input = Buffer.concat(compressed)
    const buffer = inflatedBuffer(inflateSync(input, { info: true, maxOutputLength: expected + 1 }), { inputLength: input.length, expected })
    if (!buffer) return false
    for (let row = 0; row < height; row++) if (buffer[row * (rowBytes + 1)] > MAX_FILTER) return false
    return true
  } catch { return false }
}

function isPhysicalChunk(chunk: Chunk, options: { hasData: boolean; hasPhysicalDimensions: boolean }): boolean {
  return chunk.type === 'pHYs' && !options.hasData && !options.hasPhysicalDimensions && validPhysical(chunk.data)
}

function isFinalChunk(chunk: Chunk, options: { hasData: boolean; size: number }): boolean {
  return chunk.type === 'IEND' && chunk.data.length === 0 && options.hasData && chunk.next === options.size
}

// DESIGN: Restrict metadata, palettes, interlacing and animation to preserve presentation.
function pngDimensions(bytes: Buffer): Dimensions | null {
  if (!bytes.subarray(0, signature.length).equals(signature)) return null
  const first = readChunk(bytes, signature.length)
  if (!first) return null
  const dimensions = header(first)
  if (!dimensions) return null
  let offset = first.next
  let hasPhysicalDimensions = false
  const compressed: Buffer[] = []
  while (offset < bytes.length) {
    const chunk = readChunk(bytes, offset)
    if (!chunk) return null
    offset = chunk.next
    if (isPhysicalChunk(chunk, { hasData: compressed.length > 0, hasPhysicalDimensions })) {
      hasPhysicalDimensions = true
    } else if (chunk.type === 'IDAT') {
      compressed.push(chunk.data)
    } else if (isFinalChunk(chunk, { hasData: compressed.length > 0, size: bytes.length })) {
      return validInflated(compressed, dimensions) ? dimensions : null
    } else return null
  }
  return null
}

type RasterFormat = {
  mime: string; codec: string; demuxer: string; terminal: Buffer; dimensions(bytes: Buffer): { width: number; height: number } | null
}
const profiles = new Map<string, RasterFormat>([
  ['png', { mime: 'image/png', codec: 'png', demuxer: 'png_pipe', terminal: iend, dimensions: pngDimensions }],
  ['jpeg', { mime: 'image/jpeg', codec: 'mjpeg', demuxer: 'jpeg_pipe', terminal: eoi, dimensions: proveBaselineJpeg }],
])

function snapshot(bytes: Buffer, mimeType: string): Asset {
  return { size: BigInt(bytes.length), mimeType, open(start, end) {
    if (start < EMPTY || end < start || end >= BigInt(bytes.length)) throw new RangeError('Invalid range')
    return Promise.resolve(Readable.from([bytes.subarray(Number(start), Number(end + ONE))]))
  } }
}

async function decode(asset: Asset, options: { pixels: number; signal: AbortSignal; profile: RasterFormat }): Promise<{ input: string; pixels: string }> {
  const { pixels, signal, profile } = options
  const hash = createHash('sha256')
  let count = 0
  const result = await runRecoveryDecoder({ program: 'ffmpeg', asset, signal, outputLimit: pixels * RGBA_CHANNELS,
    args: ['-xerror', '-err_detect', 'explode', '-format_whitelist', profile.demuxer, '-codec_whitelist', profile.codec,
      '-max_streams', '1', '-threads', '1', '-max_pixels', String(MAX_PIXELS), '-f', profile.demuxer, '-c:v', profile.codec,
      '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn', '-threads:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
    consume(chunk) { count += chunk.length; hash.update(chunk) },
  })
  if (count !== pixels * RGBA_CHANNELS) throw new Error('VALIDATION_FAILED')
  return { input: result.digest, pixels: hash.digest('hex') }
}

function outputAsset(output: string, { size, mimeType }: { size: number; mimeType: string }): Asset {
  return { size: BigInt(size), mimeType, open(start, end) {
    if (start < EMPTY || end < start || end >= BigInt(size)) throw new RangeError('Invalid range')
    return Promise.resolve(createReadStream(output, { start: Number(start), end: Number(end) }))
  } }
}

async function verifyOutput(options: {
  output: string; original: { bytes: Buffer; hash: string }; pixels: number; signal: AbortSignal; referencePixels: string; profile: RasterFormat
}): Promise<void> {
  const { output, original, pixels, signal, referencePixels, profile } = options
  const candidate = outputAsset(output, { size: original.bytes.length, mimeType: profile.mime })
  if ((await stat(output)).size !== original.bytes.length) throw new Error('VALIDATION_FAILED')
  const readback = await collect(candidate, signal)
  if (readback.hash !== original.hash || !readback.bytes.equals(original.bytes)) throw new Error('VALIDATION_FAILED')
  const verified = await decode(candidate, { pixels, signal, profile })
  if (verified.input !== original.hash || verified.pixels !== referencePixels ||
      (await stat(output)).size !== original.bytes.length) throw new Error('VALIDATION_FAILED')
  signal.throwIfAborted()
}

async function writeVerified(options: {
  output: string; original: { bytes: Buffer; hash: string }; pixels: number; signal: AbortSignal; referencePixels: string; profile: RasterFormat
}): Promise<void> {
  const { output, original, signal } = options
  const file = await open(output, 'wx', PRIVATE_MODE)
  let complete = false
  try {
    await file.writeFile(original.bytes, { signal })
    await file.close()
    await verifyOutput(options)
    complete = true
  } finally {
    try { await file.close() } finally { if (!complete) await unlink(output) }
  }
}

function planRaster(input: { bytes: Buffer; hash: string }, profile: RasterFormat) {
  const dimensions = profile.dimensions(input.bytes)
  if (dimensions !== null) return { original: input, dimensions, repaired: false }
  if (BigInt(input.bytes.length + profile.terminal.length) > MAX_SOURCE) return null
  const bytes = appendRasterTerminal(input.bytes, profile.mime)
  if (bytes === null) return null
  const verified = profile.dimensions(bytes)
  if (verified === null) return null
  return { original: { bytes, hash: createHash('sha256').update(bytes).digest('hex') }, dimensions: verified, repaired: true }
}

export async function renderRecoveryRaster(source: Asset, options: VerifiedOutputOptions & { format: string }): Promise<{ mime: string; repaired: boolean } | null> {
  const { format, output, signal } = options
  signal.throwIfAborted()
  // WHY: Strict decoder flags alone do not prove complete JPEG entropy. Use the profile's independent proof first.
  const profile = profiles.get(format)
  if (profile === undefined) return null
  if (source.size <= EMPTY || source.size > MAX_SOURCE) throw new Error('DECODE_BUDGET_EXCEEDED')
  const plan = planRaster(await collect(source, signal), profile)
  if (plan === null) return null
  const { original, dimensions, repaired } = plan
  const pixels = dimensions.width * dimensions.height
  const reference = await decode(snapshot(original.bytes, profile.mime), { pixels, signal, profile })
  if (reference.input !== original.hash) throw new Error('VALIDATION_FAILED')
  signal.throwIfAborted()
  await writeVerified({ output, original, pixels, signal, referencePixels: reference.pixels, profile })
  options.onVerified?.({ digest: original.hash, bytes: BigInt(original.bytes.length) })
  return { mime: profile.mime, repaired }
}
