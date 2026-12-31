import { type ChildProcessByStdio, spawn } from 'node:child_process'
import { type FileHandle, lstat, open } from 'node:fs/promises'
import type { Readable } from 'node:stream'
import { videoEnvironment } from '../../config/media.js'

const INPUT_FORMATS = 'mov,matroska,webm,avi,mpegts,mpeg,flv,ogg,asf'
const MAX_SQUARE_VIDEO_AXIS = 4096
const MAX_PIXELS = MAX_SQUARE_VIDEO_AXIS ** 2
const MAX_DURATION_SECONDS = 14_400
const MAX_ALLOCATION_BYTES = 67_108_864
const MAX_STDERR_BYTES = 65_536
const MAX_STREAMS = 16
export const MAX_REPORT_BYTES = 1_048_576
export const PROBE_TIMEOUT_MS = 30_000
export const ENCODE_TIMEOUT_MS = 7_200_000
export const BITS_PER_BYTE = 8

type Fields = Record<string, unknown>
export type Source = {
  video: Fields; audio?: Fields; duration: number; width: number; height: number
  bitrate: number; rotation: number; fps: number; mp4: boolean; compatible: boolean
}

function abortError(signal: AbortSignal): Error {
  return new Error('video rendition aborted', { cause: signal.reason })
}

export function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal)
}

type VideoProcess = ChildProcessByStdio<null, Readable, Readable>
type Command = 'ffmpeg' | 'ffprobe'
type ToolResult = { code: number | null; output: Buffer }
type Monitor = { program: Command; signal: AbortSignal; timeout: number; maxOutput: number }

// WHY: Bound both pipes, reap before cleanup/fallback, and keep paths from stderr out of errors.
function monitor(child: VideoProcess, { program, signal, timeout, maxOutput }: Monitor): Promise<ToolResult> {
  return new Promise((resolveRun, reject) => {
    const chunks: Buffer[] = []
    let stdout = 0, stderr = 0, overflow = false, timedOut = false, error: Error | undefined
    const kill = () => { try { child.kill('SIGKILL') } catch { /* WHY: The child may have exited. */ } }
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    timer.unref()
    signal.addEventListener('abort', kill, { once: true })
    child.on('error', failure => { error = failure })
    const pipeError = (failure: Error) => { error = failure; kill() }
    child.stdout.on('error', pipeError)
    child.stderr.on('error', pipeError)
    child.stdout.on('data', (part: Buffer) => {
      stdout += part.length
      if (stdout > maxOutput) { overflow = true; kill() } else chunks.push(part)
    })
    child.stderr.on('data', (part: Buffer) => {
      stderr += part.length
      if (stderr > MAX_STDERR_BYTES) { overflow = true; kill() }
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', kill)
      if (signal.aborted) return reject(abortError(signal))
      if (error) return reject(error)
      if (timedOut) return reject(new Error(`${program} timed out`))
      if (overflow) return reject(new Error(`${program} report exceeded limit`))
      resolveRun({ code, output: Buffer.concat(chunks) })
    })
    if (signal.aborted) kill()
  })
}

type VideoToolOptions = { args: string[]; signal: AbortSignal; timeout: number; maxOutput?: number }

export async function runVideoTool(program: Command, options: VideoToolOptions): Promise<ToolResult> {
  const { args, signal, timeout, maxOutput = MAX_REPORT_BYTES } = options
  aborted(signal)
  const child = spawn(program, args, { stdio: ['ignore', 'pipe', 'pipe'], env: videoEnvironment() })
  return await monitor(child, { program, signal, timeout, maxOutput })
}

/* WHY: Only local self-contained demuxers are allowed; MOV disables external references by default.
   Per-allocation and per-process limits complement, not replace, worker quotas. */
export const videoInputOptions = (input: string) => [
  '-protocol_whitelist', 'file,pipe', '-format_whitelist', INPUT_FORMATS,
  '-max_alloc', String(MAX_ALLOCATION_BYTES), '-max_streams', String(MAX_STREAMS),
  '-probesize', '5000000', '-analyzeduration', '10000000',
  '-threads', '2', '-max_pixels', String(MAX_PIXELS), '-i', input,
]

function object(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function fields(value: unknown): Fields {
  return object(value) ? value : {}
}

export async function probe({ input, signal, hls = false }: {input: string; signal: AbortSignal; hls?: boolean}) {
  const options = hls
    ? ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'hls,mov', '-max_streams', String(MAX_STREAMS), '-i', input]
    : videoInputOptions(input)
  const result = await runVideoTool('ffprobe', { args: ['-v', 'error', ...options, '-show_streams', '-show_format',
    ...(hls ? ['-show_data'] : []), '-of', 'json'], signal, timeout: PROBE_TIMEOUT_MS })
  if (result.code !== 0) throw new Error('video probe failed')
  return parseProbeReport(result.output, hls)
}

function parseProbeReport(output: Buffer, hls: boolean) {
  let report: unknown
  try { report = JSON.parse(output.toString('utf8')) } catch { throw new Error('invalid video probe report') }
  if (!object(report)) throw new Error('invalid video probe report')
  const streams: unknown = report.streams
  if (streams != null && hls && !Array.isArray(streams)) throw new Error('invalid video probe report')
  const entries: unknown[] = Array.isArray(streams) ? streams : []
  if (!entries.every(object)) throw new Error('invalid video probe report')
  return { streams: entries, format: fields(report.format) }
}

export function number(value: unknown): number {
  return typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN
}

export function streamIndex(stream: Fields): string {
  const index = number(stream.index)
  if (!Number.isSafeInteger(index) || index < 0 || index >= MAX_STREAMS) throw new Error('invalid video stream index')
  return String(index)
}

const DEFAULT_FPS = 30
const MAX_FPS = 120
function frameRate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return DEFAULT_FPS
  const [numerator, denominator] = value.split('/').map(Number)
  const rate = numerator / denominator
  return Number.isFinite(rate) && rate > 0 && rate <= MAX_FPS ? rate : DEFAULT_FPS
}

const QUARTER_TURN = 90
const HALF_TURN = 180
const FULL_TURN = 360
const ROTATION_TOLERANCE_DEGREES = 0.01
function displayRotation(video: Fields): number {
  const side: unknown[] = Array.isArray(video.side_data_list) ? video.side_data_list : []
  const raw = side.map(fields).find(item => item.rotation !== undefined)?.rotation ?? fields(video.tags).rotate ?? 0
  const angle = number(raw)
  const snapped = Math.round(angle / QUARTER_TURN) * QUARTER_TURN
  if (!Number.isFinite(angle) || Math.abs(angle - snapped) > ROTATION_TOLERANCE_DEGREES) throw new Error('unsupported video rotation')
  return (snapped % FULL_TURN + FULL_TURN) % FULL_TURN
}

export function isAacLc(audio: Fields): boolean {
  return audio.codec_name === 'aac' && audio.profile === 'LC'
}

function compatibleTracks(video: Fields, audio?: Fields): boolean {
  const profile = typeof video.profile === 'string' ? video.profile.toLowerCase() : ''
  const compatible = video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' &&
    ['baseline', 'constrained baseline', 'main', 'high'].includes(profile)
  const channels = number(audio?.channels)
  return compatible && (!audio || (isAacLc(audio) && channels <= 2 && channels > 0))
}

function isMp4(format: Fields): boolean {
  const names = typeof format.format_name === 'string' ? format.format_name.split(',') : []
  // WHY: QuickTime shares the MOV demuxer but is not assumed to be an MP4.
  const majorBrand = fields(format.tags).major_brand
  return names.includes('mp4') && !(typeof majorBrand === 'string' && majorBrand.trim().toLowerCase() === 'qt')
}

function dimensions(video: Fields, { duration, rotation }: { duration: number; rotation: number }) {
  const width = number(video.width), height = number(video.height)
  const validSize = Number.isInteger(width) && Number.isInteger(height) && width >= 2 && height >= 2 && width * height <= MAX_PIXELS
  const validDuration = Number.isFinite(duration) && duration > 0 && duration <= MAX_DURATION_SECONDS
  if (!validSize || !validDuration) throw new Error('video dimensions or duration outside rendition limits')
  return rotation % HALF_TURN !== 0 ? { width: height, height: width } : { width, height }
}

export async function inspectVideo(input: string, { size, signal }: { size: number; signal: AbortSignal }): Promise<Source> {
  const { streams, format } = await probe({ input, signal })
  const video = streams.find(stream => stream.codec_type === 'video' && number(fields(stream.disposition).attached_pic ?? 0) !== 1)
  const audio = streams.find(stream => stream.codec_type === 'audio')
  if (!video) throw new Error('video stream missing')
  streamIndex(video)
  if (audio) streamIndex(audio)
  const duration = number(format.duration)
  const rotation = displayRotation(video)
  const shape = dimensions(video, { duration, rotation })
  const bitrate = size * BITS_PER_BYTE / duration
  return { video, audio, duration, ...shape, bitrate, rotation, fps: frameRate(video.avg_frame_rate), mp4: isMp4(format), compatible: compatibleTracks(video, audio) }
}

export function streamMaps(source: Source): string[] {
  return ['-map', `0:${streamIndex(source.video)}`, ...(source.audio ? ['-map', `0:${streamIndex(source.audio)}`] : [])]
}

const BOX_HEADER_BYTES = 8
const EXTENDED_HEADER_BYTES = 16
const BOX_TYPE_OFFSET = 4
const MAX_TOP_LEVEL_BOXES = 10_000

async function boxHeader(file: FileHandle, { header, offset, size }: { header: Buffer; offset: number; size: number }) {
  const { bytesRead } = await file.read(header, 0, BOX_HEADER_BYTES, offset)
  if (bytesRead !== BOX_HEADER_BYTES) return undefined
  const type = header.toString('ascii', BOX_TYPE_OFFSET, BOX_HEADER_BYTES)
  let length = header.readUInt32BE(0)
  let minimum = BOX_HEADER_BYTES
  if (length === 1) {
    if (offset + EXTENDED_HEADER_BYTES > size) return undefined
    const extended = await file.read(header, BOX_HEADER_BYTES, BOX_HEADER_BYTES, offset + BOX_HEADER_BYTES)
    if (extended.bytesRead !== BOX_HEADER_BYTES) return undefined
    const large = header.readBigUInt64BE(BOX_HEADER_BYTES)
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return undefined
    length = Number(large)
    minimum = EXTENDED_HEADER_BYTES
  } else if (length === 0) length = size - offset
  return length < minimum || offset + length > size ? undefined : { type, length }
}

// WHY: Scan bounded top-level headers only; malformed or incomplete boxes cannot prove fast start.
export async function fastStart(path: string, size: number): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    let offset = 0, seenMedia = false
    const header = Buffer.alloc(EXTENDED_HEADER_BYTES)
    for (let boxes = 0; boxes < MAX_TOP_LEVEL_BOXES && offset + BOX_HEADER_BYTES <= size; boxes++) {
      const box = await boxHeader(file, { header, offset, size })
      if (!box) return false
      if (box.type === 'mdat') seenMedia = true
      if (box.type === 'moov') return !seenMedia
      offset += box.length
    }
    return false
  } finally { await file.close() }
}

export async function nonempty(path: string): Promise<number> {
  const info = await lstat(path)
  if (!info.isFile() || info.size <= 0) throw new Error('missing video rendition artifact')
  return info.size
}

const DURATION_TOLERANCE = 0.02
export function durationMatches(actual: number, expected: number): boolean {
  return !(Math.abs(actual - expected) > Math.max(1, expected * DURATION_TOLERANCE))
}
