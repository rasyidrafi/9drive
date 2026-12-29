import type { VerifiedOutputOptions } from './verified-output.js'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { collect } from '../compression/validate-io.js'
import type { Asset } from '../compression/validate.js'
import { decodeWebpAnimation } from './webp-frames.js'
import { runRecoveryDecoder } from './sandbox.js'

const MAX_SOURCE_BYTES = 16_777_216n
const MAX_PIXELS = 16_000_000
const EMPTY_BYTES = 0n
const ONE_BYTE = 1n
const RIFF_SIZE_OFFSET = 4
const RIFF_HEADER_BYTES = 8
const WEBP_TAG_END = 16
const CHUNK_DATA_OFFSET = 20
const MIN_LOSSLESS_DATA_BYTES = 5
const MIN_WEBP_BYTES = 26
const LOSSLESS_SIGNATURE = 0x2f
const LOSSLESS_HEADER_OFFSET = 21
const VERSION_SHIFT = 29
const DIMENSION_MASK = 0x3fff
const HEIGHT_SHIFT = 14
const RGBA_BYTES_PER_PIXEL = 4
const PRIVATE_FILE_MODE = 0o600

function hasSimpleLosslessContainer(bytes: Buffer): boolean {
  if (bytes.length < MIN_WEBP_BYTES || bytes.toString('ascii', 0, RIFF_SIZE_OFFSET) !== 'RIFF' ||
      bytes.readUInt32LE(RIFF_SIZE_OFFSET) !== bytes.length - RIFF_HEADER_BYTES ||
      bytes.toString('ascii', RIFF_HEADER_BYTES, WEBP_TAG_END) !== 'WEBPVP8L') return false
  const length = bytes.readUInt32LE(WEBP_TAG_END)
  return length >= MIN_LOSSLESS_DATA_BYTES && CHUNK_DATA_OFFSET + length + (length & 1) === bytes.length &&
    ((length & 1) === 0 || bytes.at(-1) === 0) && bytes.readUInt8(CHUNK_DATA_OFFSET) === LOSSLESS_SIGNATURE
}

function simpleLosslessDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (!hasSimpleLosslessContainer(bytes)) return null
  const header = bytes.readUInt32LE(LOSSLESS_HEADER_OFFSET)
  if ((header >>> VERSION_SHIFT) !== 0) return null
  const width = (header & DIMENSION_MASK) + 1
  const height = ((header >>> HEIGHT_SHIFT) & DIMENSION_MASK) + 1
  if (width * height > MAX_PIXELS) throw new Error('DECODE_BUDGET_EXCEEDED')
  return { width, height }
}

function validateRange(options: { start: bigint; end: bigint; size: number }): void {
  const { start, end, size } = options
  if (start < EMPTY_BYTES || end < start || end >= BigInt(size)) throw new RangeError('Invalid range')
}

function snapshotAsset(bytes: Buffer): Asset {
  return {
    size: BigInt(bytes.length), mimeType: 'image/webp',
    open(start, end) {
      validateRange({ start, end, size: bytes.length })
      return Promise.resolve(Readable.from([bytes.subarray(Number(start), Number(end + ONE_BYTE))]))
    },
  }
}

async function decode(asset: Asset, options: { pixels: number; signal: AbortSignal }): Promise<{ pixels: string; input: string }> {
  const { pixels, signal } = options
  let decoded = 0
  const hash = createHash('sha256')
  const result = await runRecoveryDecoder({
    program: 'ffmpeg', asset, signal, outputLimit: pixels * RGBA_BYTES_PER_PIXEL,
    args: ['-xerror', '-err_detect', 'explode', '-format_whitelist', 'webp_pipe',
      '-codec_whitelist', 'webp', '-max_streams', '1', '-threads', '1', '-max_pixels', String(MAX_PIXELS),
      '-f', 'webp_pipe', '-c:v', 'webp',
      '-i', 'pipe:0', '-map', '0:v:0', '-an', '-sn', '-dn', '-threads:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgba', 'pipe:1'],
    consume(chunk) { decoded += chunk.length; hash.update(chunk) },
  })
  if (decoded !== pixels * RGBA_BYTES_PER_PIXEL) throw new Error('VALIDATION_FAILED')
  return { pixels: hash.digest('hex'), input: result.digest }
}

function outputAsset(output: string, size: number): Asset {
  return {
    size: BigInt(size), mimeType: 'image/webp',
    open(start, end) {
      validateRange({ start, end, size })
      return Promise.resolve(createReadStream(output, { start: Number(start), end: Number(end) }))
    },
  }
}

async function verifyCandidate(options: {
  output: string; original: { bytes: Buffer; hash: string }; pixels: number | undefined;
  reference: { pixels: string; input: string }; signal: AbortSignal
}): Promise<void> {
  const { output, original, pixels, reference, signal } = options
  const candidate = outputAsset(output, original.bytes.length)
  if ((await stat(output)).size !== original.bytes.length) throw new Error('VALIDATION_FAILED')
  const verified = await collect(candidate, signal)
  if (verified.hash !== original.hash || !verified.bytes.equals(original.bytes)) throw new Error('VALIDATION_FAILED')
  const candidatePixels = pixels === undefined ? await decodeWebpAnimation(verified.bytes, signal) : await decode(candidate, { pixels, signal })
  if (!candidatePixels || reference.pixels !== candidatePixels.pixels || candidatePixels.input !== original.hash ||
      (await stat(output)).size !== original.bytes.length) throw new Error('VALIDATION_FAILED')
  signal.throwIfAborted()
}

async function writeVerifiedCandidate(options: {
  output: string; original: { bytes: Buffer; hash: string }; pixels: number | undefined;
  reference: { pixels: string; input: string }; signal: AbortSignal
}): Promise<void> {
  const { output, original, signal } = options
  // WHY: Exclusive creation keeps an existing artifact untouched on any failure.
  const file = await open(output, 'wx', PRIVATE_FILE_MODE)
  let complete = false
  try {
    await file.writeFile(original.bytes, { signal })
    await file.close()
    await verifyCandidate(options)
    complete = true
  } finally {
    try {
      await file.close()
    } finally {
      if (!complete) await unlink(output)
    }
  }
}

export async function renderRecoveryImage(source: Asset, options: VerifiedOutputOptions & { format: string }): Promise<{ mime: string } | null> {
  const { format, output, signal } = options
  signal.throwIfAborted()
  if (format !== 'webp') return null
  if (source.size <= EMPTY_BYTES || source.size > MAX_SOURCE_BYTES) throw new Error('DECODE_BUDGET_EXCEEDED')
  const original = await collect(source, signal)
  const dimensions = simpleLosslessDimensions(original.bytes)
  const pixels = dimensions ? dimensions.width * dimensions.height : undefined
  const reference = pixels === undefined ? await decodeWebpAnimation(original.bytes, signal) :
    await decode(snapshotAsset(original.bytes), { pixels, signal })
  if (!reference) return null
  if (reference.input !== original.hash) throw new Error('VALIDATION_FAILED')
  signal.throwIfAborted()
  await writeVerifiedCandidate({ output, original, pixels, reference, signal })
  options.onVerified?.({ digest: original.hash, bytes: BigInt(original.bytes.length) })
  return { mime: 'image/webp' }
}
