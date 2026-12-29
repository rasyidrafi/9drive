import { spawn } from 'node:child_process'
import { mediaConfig } from '../../config/media.js'

const MAX_DURATION_SECONDS = 14_400
const MAX_PIXELS = 8_294_400
const MAX_ALLOC_BYTES = 67_108_864
const MAX_PROBE_BYTES = 262_144
const MAX_PROBE_SIZE_BYTES = 5_242_880
const MAX_ANALYZE_US = 5_000_000
const MAX_STREAMS = 8
const MAX_LOG_BYTES = 65_536
const PROBE_TIMEOUT_MS = 10_000
const MS_PER_SECOND = 1_000

const FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm'
// WHY: ffprobe also opens audio streams when probing a video track. Only video is mapped into the sprite.
const CODEC_WHITELIST = 'h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,mjpeg,libvpx,libvpx-vp9,aac,opus,vorbis,mp3float,mp3'
const CODEC_NAMES = new Set(['h264', 'hevc', 'mpeg4', 'vp8', 'vp9', 'av1', 'mjpeg'])

export const inputSecurityArgs = [
  '-max_alloc',
  String(MAX_ALLOC_BYTES),
  '-protocol_whitelist',
  'file,pipe',
  '-format_whitelist',
  FORMAT_WHITELIST,
  // WHY: MOV disables external references by default; its private flags break Matroska/WebM.
  '-max_streams',
  String(MAX_STREAMS),
  '-max_probe_packets',
  '256',
  '-probesize',
  String(MAX_PROBE_SIZE_BYTES),
  '-analyzeduration',
  String(MAX_ANALYZE_US),
  '-codec_whitelist',
  CODEC_WHITELIST,
  '-threads',
  '1',
  '-max_pixels',
  String(MAX_PIXELS),
]

type VideoInfo = { stream: number; durationMs: number }
type RunOptions = { args: string[]; signal: AbortSignal; timeoutMs: number; maxStdout: number }
type Child = ReturnType<typeof spawn>

function abortError(signal: AbortSignal): Error {
  const error = new Error('storyboard generation aborted', { cause: signal.reason })
  error.name = 'AbortError'
  return error
}

export function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal)
}

export function run(
  program: 'ffmpeg' | 'ffprobe',
  options: RunOptions,
): Promise<Buffer | undefined> {
  checkAbort(options.signal)
  let child: Child
  try {
    child = spawn(program, options.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: mediaConfig.executablePath ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    })
  } catch {
    return Promise.resolve(undefined)
  }
  return collectOutput(child, options)
}

function killChild(child: Child): void {
  try {
    child.kill('SIGKILL')
  } catch {
    /* WHY: The child may already have exited. */
  }
}

function collectOutput(
  child: Child,
  { signal, timeoutMs, maxStdout }: RunOptions,
): Promise<Buffer | undefined> {
  return new Promise((resolveRun, reject) => {
    const chunks: Buffer[] = []
    let stdoutLength = 0
    let stderrLength = 0
    let failed = false
    const fail = () => {
      if (failed) return
      failed = true
      killChild(child)
    }
    const timer = setTimeout(fail, timeoutMs)
    timer.unref()

    child.on('error', fail)
    child.stdout?.on('error', fail)
    child.stderr?.on('error', fail)
    child.stdout?.on('data', (part: Buffer) => {
      if (failed) return
      stdoutLength += part.length
      if (stdoutLength > maxStdout) {
        fail()
        return
      }
      chunks.push(part)
    })
    child.stderr?.on('data', (part: Buffer) => {
      if (failed) return
      stderrLength += part.length
      if (stderrLength > MAX_LOG_BYTES) fail()
    })
    // WHY: Keep cancellation active through close so a killed child cannot overlap later work.
    child.once('close', (code: number | null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', fail)
      if (signal.aborted) {
        reject(abortError(signal))
        return
      }
      resolveRun(!failed && code === 0 ? Buffer.concat(chunks, stdoutLength) : undefined)
    })
    signal.addEventListener('abort', fail, { once: true })
    if (signal.aborted) fail()
  })
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function isVideoStream(stream: Record<string, unknown> | null): stream is Record<string, unknown> {
  if (stream?.codec_type !== 'video') return false
  const disposition = record(stream.disposition)
  return !(disposition && Number(disposition.attached_pic) === 1)
}

function hasBoundedDimensions(video: Record<string, unknown>): boolean {
  const width = numberValue(video.width)
  const height = numberValue(video.height)
  return (
    width !== null &&
    height !== null &&
    Number.isInteger(width) &&
    Number.isInteger(height) &&
    width >= 1 &&
    height >= 1 &&
    width <= MAX_PIXELS &&
    height <= MAX_PIXELS &&
    width * height <= MAX_PIXELS
  )
}

function probeDurationMs(streamValue: unknown, formatValue: unknown): number | null {
  const streamDuration = numberValue(streamValue)
  const formatDuration = numberValue(formatValue)
  const duration = streamDuration !== null && streamDuration > 0 ? streamDuration : formatDuration
  if (duration === null || duration <= 0 || duration > MAX_DURATION_SECONDS) return null
  const durationMs = Math.round(duration * MS_PER_SECOND)
  return Number.isSafeInteger(durationMs) && durationMs >= 1 ? durationMs : null
}

function findVideoStream(streams: unknown): Record<string, unknown> | null {
  if (!Array.isArray(streams) || streams.length < 1 || streams.length > MAX_STREAMS) return null
  const video = streams.map(record).find(isVideoStream)
  return video && typeof video.codec_name === 'string' && CODEC_NAMES.has(video.codec_name)
    ? video
    : null
}

function streamIndex(value: unknown): number | null {
  const index = numberValue(value)
  return index !== null && Number.isInteger(index) && index >= 0 && index < MAX_STREAMS
    ? index
    : null
}

function parseProbe(raw: Buffer): VideoInfo | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    return null
  }
  const root = record(parsed)
  if (!root) return null
  const video = findVideoStream(root.streams)
  if (!video) return null

  const stream = streamIndex(video.index)
  if (stream === null || !hasBoundedDimensions(video)) return null
  const durationMs = probeDurationMs(video.duration, record(root.format)?.duration)
  return durationMs === null ? null : { stream, durationMs }
}

export async function probe(input: string, signal: AbortSignal): Promise<VideoInfo | null> {
  const args = [
    '-hide_banner',
    '-v',
    'error',
    ...inputSecurityArgs,
    '-show_entries',
    'format=duration:stream=index,codec_type,codec_name,width,height,duration:stream_disposition=attached_pic',
    '-of',
    'json',
    '-i',
    input,
  ]
  const output = await run('ffprobe', {
    args,
    signal,
    timeoutMs: PROBE_TIMEOUT_MS,
    maxStdout: MAX_PROBE_BYTES,
  })
  if (!output) return null
  checkAbort(signal)
  return parseProbe(output)
}
