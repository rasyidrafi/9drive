import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open, stat, unlink } from 'node:fs/promises'
import { Readable } from 'node:stream'
import type { Asset } from '../compression/validate.js'
import { parseGif } from '../compression/validate-image-gif.js'
import { collect } from '../compression/validate-io.js'
import { validateGifLzw } from './gif-lzw.js'
import { truncatedGifPrefix } from './gif-partial.js'
import { runRecoveryDecoder } from './sandbox.js'
import type { VerifiedOutputOptions } from './verified-output.js'

const MAX_SOURCE_BYTES = 16_777_216n
const MAX_PIXELS = 16_000_000
const MAX_DECODED_BYTES = 268_435_456
const GIF_TRAILER = 0x3b
const SCREEN_WIDTH_OFFSET = 6
const SCREEN_HEIGHT_OFFSET = 8
const RGBA_BYTES_PER_PIXEL = 4
const ARTIFACT_MODE = 0o600
const ZERO_OFFSET = 0n
const INCLUSIVE_END = 1n
const GIF_MIME = 'image/gif'

type GifCoverage = { frames: number; totalFrames: null; missingTail: true }
type GifPlan = { bytes: Buffer; frames: number; repaired: boolean; coverage?: GifCoverage }
type Decoded = { input: string; frames: string }
type OutputOptions = VerifiedOutputOptions

function snapshot(bytes: Buffer): Asset {
  return {
    size: BigInt(bytes.length),
    mimeType: GIF_MIME,
    open(start, end) {
      if (start < ZERO_OFFSET || end < start || end >= BigInt(bytes.length))
        throw new RangeError('Invalid range')
      return Promise.resolve(
        Readable.from([bytes.subarray(Number(start), Number(end + INCLUSIVE_END))]),
      )
    },
  }
}

function structure(bytes: Buffer): number | null {
  try {
    return parseGif(bytes)
  } catch {
    return null
  }
}

export function planGif(original: Buffer): GifPlan | null {
  const frames = structure(original)
  if (frames !== null) return { bytes: original, frames, repaired: false }
  return planPrefix(original)
}

function planPrefix(original: Buffer): GifPlan | null {
  const prefix = truncatedGifPrefix(original)
  if (!prefix) return null
  const bytes = Buffer.concat([original.subarray(0, prefix.end), Buffer.from([GIF_TRAILER])])
  const frames = structure(bytes)
  if (frames !== prefix.frames) return null
  return {
    bytes,
    frames,
    repaired: true,
    coverage: { frames, totalFrames: null, missingTail: true },
  }
}

function decodedByteCount(plan: GifPlan): number {
  const pixels =
    plan.bytes.readUInt16LE(SCREEN_WIDTH_OFFSET) * plan.bytes.readUInt16LE(SCREEN_HEIGHT_OFFSET)
  const expected = pixels * plan.frames * RGBA_BYTES_PER_PIXEL
  if (pixels > MAX_PIXELS || expected > MAX_DECODED_BYTES) throw new Error('DECODE_BUDGET_EXCEEDED')
  return expected
}

async function decode(
  asset: Asset,
  options: { expected: number; signal: AbortSignal },
): Promise<Decoded> {
  const { expected, signal } = options
  let length = 0
  const hash = createHash('sha256')
  const result = await runRecoveryDecoder({
    program: 'ffmpeg',
    asset,
    signal,
    outputLimit: expected,
    args: [
      '-xerror',
      '-err_detect',
      'explode',
      '-format_whitelist',
      'gif',
      '-codec_whitelist',
      'gif',
      '-max_streams',
      '1',
      '-threads',
      '1',
      '-max_pixels',
      String(MAX_PIXELS),
      '-ignore_loop',
      '1',
      '-f',
      'gif',
      '-c:v',
      'gif',
      '-i',
      'pipe:0',
      '-map',
      '0:v:0',
      '-an',
      '-sn',
      '-dn',
      '-threads:v',
      '1',
      '-vsync',
      '0',
      '-f',
      'rawvideo',
      '-pix_fmt',
      'rgba',
      'pipe:1',
    ],
    consume(chunk) {
      length += chunk.length
      hash.update(chunk)
    },
  })
  if (length !== expected) throw new Error('VALIDATION_FAILED')
  return { input: result.digest, frames: hash.digest('hex') }
}

function fileAsset(output: string, length: number): Asset {
  return {
    size: BigInt(length),
    mimeType: GIF_MIME,
    open(start, end) {
      if (start < ZERO_OFFSET || end < start || end >= BigInt(length))
        throw new RangeError('Invalid range')
      return Promise.resolve(createReadStream(output, { start: Number(start), end: Number(end) }))
    },
  }
}

async function verifyArtifact(
  options: OutputOptions & {
    bytes: Buffer
    expected: number
    expectedHash: string
    reference: Decoded
  },
): Promise<void> {
  const { output, signal, bytes, expected, expectedHash, reference } = options
  const candidate = fileAsset(output, bytes.length)
  if ((await stat(output)).size !== bytes.length) throw new Error('VALIDATION_FAILED')
  const verified = await collect(candidate, signal)
  if (verified.hash !== expectedHash || !verified.bytes.equals(bytes))
    throw new Error('VALIDATION_FAILED')
  const result = await decode(candidate, { expected, signal })
  if (
    result.input !== expectedHash ||
    result.frames !== reference.frames ||
    (await stat(output)).size !== bytes.length
  )
    throw new Error('VALIDATION_FAILED')
  signal.throwIfAborted()
}

async function writeArtifact(
  options: OutputOptions & {
    bytes: Buffer
    expected: number
    expectedHash: string
    reference: Decoded
  },
): Promise<void> {
  const { output, signal, bytes } = options
  signal.throwIfAborted()
  const file = await open(output, 'wx', ARTIFACT_MODE)
  let complete = false
  try {
    await file.writeFile(bytes, { signal })
    await file.close()
    await verifyArtifact(options)
    complete = true
  } finally {
    try {
      await file.close()
    } finally {
      if (!complete) await unlink(output)
    }
  }
}

export async function renderRecoveryGif(
  source: Asset,
  options: OutputOptions,
): Promise<{ mime: string; repaired: boolean; coverage?: GifCoverage } | null> {
  const { signal } = options
  signal.throwIfAborted()
  if (source.size <= ZERO_OFFSET || source.size > MAX_SOURCE_BYTES)
    throw new Error('DECODE_BUDGET_EXCEEDED')
  const original = await collect(source, signal)
  const plan = planGif(original.bytes)
  if (!plan) return null
  const expected = decodedByteCount(plan)
  if (!validateGifLzw(plan.bytes)) return null
  const expectedHash = createHash('sha256').update(plan.bytes).digest('hex')
  const reference = await decode(snapshot(plan.bytes), { expected, signal })
  if (reference.input !== expectedHash) throw new Error('VALIDATION_FAILED')
  await writeArtifact({ ...options, bytes: plan.bytes, expected, expectedHash, reference })
  options.onVerified?.({ digest: expectedHash, bytes: BigInt(plan.bytes.length) })
  const { repaired, coverage } = plan
  return coverage ? { mime: GIF_MIME, repaired, coverage } : { mime: GIF_MIME, repaired }
}
