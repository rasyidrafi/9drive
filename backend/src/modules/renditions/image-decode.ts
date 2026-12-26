import { mediaConfig } from '../../config/media.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import sharp, { type Sharp } from 'sharp'
import { abortable } from '../media-frames/abortable.js'
import { MAX_INPUT_PIXELS } from '../media-frames/still.js'
import { MAX_INPUT_BYTES, PREVIEW_EDGE, checkAbort, abortReason } from './image-source.js'

const MAX_FRAME_BYTES = 33_554_432
const MAX_FFMPEG_ALLOCATION_BYTES = 268_435_456
const SHARP_TIMEOUT_SECONDS = 30
const DECODE_TIMEOUT_MS = 30_000

// WHY: FFmpeg's whitelist matches decoder names, not just codec names.
const CODEC_WHITELIST = 'h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,mjpeg,libvpx,libvpx-vp9'
const EXIF_ORIENTATION = {
  normal: 1,
  mirrorHorizontal: 2,
  rotate180: 3,
  mirrorVertical: 4,
  transpose: 5,
  rotate90: 6,
  transverse: 7,
  rotate270: 8,
} as const
const QUARTER_TURN_DEGREES = 90
const HALF_TURN_DEGREES = 180
const THREE_QUARTER_TURN_DEGREES = 270

function orient(pipeline: Sharp, orientation: number): Sharp {
  switch (orientation) {
    case EXIF_ORIENTATION.mirrorHorizontal: return pipeline.flop()
    case EXIF_ORIENTATION.rotate180: return pipeline.rotate(HALF_TURN_DEGREES)
    case EXIF_ORIENTATION.mirrorVertical: return pipeline.flip()
    case EXIF_ORIENTATION.transpose: return pipeline.flip().rotate(QUARTER_TURN_DEGREES)
    case EXIF_ORIENTATION.rotate90: return pipeline.rotate(QUARTER_TURN_DEGREES)
    case EXIF_ORIENTATION.transverse: return pipeline.flop().rotate(QUARTER_TURN_DEGREES)
    case EXIF_ORIENTATION.rotate270: return pipeline.rotate(THREE_QUARTER_TURN_DEGREES)
    default: return pipeline
  }
}

type DecodeOptions = {
  orientation: number
  signal: AbortSignal
}

export async function encodeWebp(input: string | Buffer, { orientation, signal }: DecodeOptions): Promise<Buffer> {
  const source = typeof input === 'string'
    ? sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1, sequentialRead: true })
    : sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })

  // WHY: FFmpeg already applies orientation unless Sharp supplied explicit EXIF orientation.
  const oriented = typeof input === 'string' ? source.autoOrient() : orient(source, orientation)
  const pipeline = oriented
    .resize(PREVIEW_EDGE, PREVIEW_EDGE, { fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80, effort: 4, smartSubsample: true })
    .timeout({ seconds: SHARP_TIMEOUT_SECONDS })
  return await abortable(signal, () => pipeline.toBuffer())
}

function heifArgs(orientation: number): string[] {
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-protocol_whitelist', 'pipe',
    '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    '-filter_threads', '1',
    '-codec_whitelist', CODEC_WHITELIST,
    '-threads', '1',
    '-max_pixels', String(MAX_INPUT_PIXELS),
    '-max_alloc', String(MAX_FFMPEG_ALLOCATION_BYTES),
  ]
  // WHY: Apply explicit EXIF orientation in Sharp without also applying FFmpeg's display matrix.
  if (orientation >= EXIF_ORIENTATION.mirrorHorizontal) args.push('-noautorotate')
  args.push(
    '-i', 'pipe:0',
    '-frames:v', '1',
    '-an', '-sn', '-dn',
    '-vf', `scale=w='min(${PREVIEW_EDGE},iw)':h='min(${PREVIEW_EDGE},ih)':force_original_aspect_ratio=decrease`,
    '-f', 'image2pipe', '-vcodec', 'png', '-threads', '1', 'pipe:1',
  )
  return args
}

async function decodeHeifFirstFramePng(input: Buffer, { orientation, signal }: DecodeOptions): Promise<Buffer> {
  checkAbort(signal)
  const timeout = AbortSignal.timeout(DECODE_TIMEOUT_MS)
  const combined = AbortSignal.any([signal, timeout])
  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn('ffmpeg', heifArgs(orientation), {
      stdio: ['pipe', 'pipe', 'pipe'], env: { PATH: mediaConfig.executablePath },
    })
  } catch {
    throw new Error('media decode failed')
  }
  return await collectHeifFrame(child, { input, signal, timeout, combined })
}

type HeifFrameInput = { input: Buffer; signal: AbortSignal; timeout: AbortSignal; combined: AbortSignal }

function killDecoder(child: ChildProcessWithoutNullStreams): void {
  try { child.stdin.destroy() } catch { /* WHY: Still kill the child if stdin is already gone. */ }
  try { child.kill('SIGKILL') } catch { /* WHY: The child may already have exited. */ }
}

function drainDecoderErrors({ stdin, stdout, stderr }: ChildProcessWithoutNullStreams): void {
  // WHY: Stream errors (including EPIPE on cancellation) must not bypass close.
  const ignoreStreamError = () => undefined
  stdin.on('error', ignoreStreamError)
  stderr.resume()
  stderr.on('error', ignoreStreamError)
  stdout.on('error', ignoreStreamError)
}

function collectHeifFrame(child: ChildProcessWithoutNullStreams, { input, signal, timeout, combined }: HeifFrameInput): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    let produced = 0
    let settled = false
    let failed = false
    let overflow = false

    const kill = () => killDecoder(child)
    combined.addEventListener('abort', kill, { once: true })

    child.on('error', () => { failed = true })
    drainDecoderErrors(child)
    child.stdout.on('data', (chunk: Buffer) => {
      if (settled || overflow) return
      produced += chunk.length
      if (produced > MAX_FRAME_BYTES) {
        overflow = true
        kill()
        return
      }
      chunks.push(chunk)
    })
    child.once('close', (code) => {
      settled = true
      combined.removeEventListener('abort', kill)
      if (signal.aborted) return reject(abortReason(signal))
      if (timeout.aborted) return reject(new Error('media decode timed out'))
      if (failed || overflow || code !== 0 || produced === 0) {
        return reject(new Error('media decode failed'))
      }
      resolve(Buffer.concat(chunks, produced))
    })

    // WHY: A cancellation during spawn must still kill the child and wait for close.
    if (combined.aborted) return kill()
    try {
      child.stdin.end(input)
    } catch {
      failed = true
      kill()
    }
  })
}

export async function renderHeif(input: string, { orientation, signal }: { orientation?: number; signal: AbortSignal }): Promise<Buffer> {
  checkAbort(signal)
  const bytes = await readFile(input, { signal })
  checkAbort(signal)
  if (bytes.length === 0 || bytes.length > MAX_INPUT_BYTES) throw new Error('media input too large')
  const options = { orientation: heifOrientation(orientation), signal }
  const frame = await decodeHeifFirstFramePng(bytes, options)
  checkAbort(signal)
  return await encodeWebp(frame, options)
}

function heifOrientation(raw: number | undefined): number {
  const { normal, rotate270 } = EXIF_ORIENTATION
  return raw !== undefined && Number.isInteger(raw) && raw >= normal && raw <= rotate270 ? raw : normal
}
