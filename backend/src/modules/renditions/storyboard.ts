import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

/**
 * Optional video timeline storyboard: a static WebP sprite sheet plus a
 * WebVTT cue map referring to `storyboard.webp` by a relative media fragment.
 *
 * FFmpeg runs without a shell and is limited to local container formats,
 * bounded probes/allocations/pixels/CPU threads/output bytes/wall time.
 * Aborting rejects with an AbortError; unsupported media, unavailable tools,
 * resource-limit hits and child failures return undefined so the optional
 * rendition can simply be skipped.
 */

const VTT_NAME = 'storyboard.vtt'
const SPRITE_NAME = 'storyboard.webp'

const TILE_WIDTH = 160
const TILE_HEIGHT = 90
const MAX_COLUMNS = 10
const MAX_TILES = 100
const MIN_INTERVAL_MS = 5_000

const MAX_DURATION_SECONDS = 4 * 60 * 60
const MAX_INPUT_BYTES = 2n * 1024n * 1024n * 1024n
const MAX_PIXELS = 3840 * 2160
const MAX_ALLOC = 64 * 1024 * 1024
const MAX_PROBE_OUTPUT = 256 * 1024
const MAX_SPRITE_BYTES = 4 * 1024 * 1024
const MAX_LOG_BYTES = 64 * 1024
const PROBE_TIMEOUT_MS = 10_000
const GENERATE_TIMEOUT_MS = 30_000

const FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm'
const CODEC_WHITELIST = 'h264,hevc,mpeg4,vp8,vp9,av1,libdav1d,libaom-av1,mjpeg,libvpx,libvpx-vp9'
const CODEC_NAMES = new Set(['h264', 'hevc', 'mpeg4', 'vp8', 'vp9', 'av1', 'mjpeg'])

interface RunResult {
  stdout: Buffer
  code: number | null
  overflow: boolean
  timedOut: boolean
  unavailable: boolean
}

interface VideoInfo {
  stream: number
  durationMs: number
}

function abortError(signal: AbortSignal): Error {
  const error = new Error('storyboard generation aborted', { cause: signal.reason })
  error.name = 'AbortError'
  return error
}

function checkAbort(signal: AbortSignal): void {
  if (signal.aborted) throw abortError(signal)
}

// Keep stdin closed, capture bounded stdout, and drain/discard bounded stderr.
// Resolve only after the child actually closes so a killed process cannot
// overlap later work. The abort listener stays installed through close.
function run(
  program: 'ffmpeg' | 'ffprobe',
  args: string[],
  signal: AbortSignal,
  timeoutMs: number,
  maxStdout: number,
): Promise<RunResult> {
  checkAbort(signal)
  return new Promise((resolveRun, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(program, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      })
    } catch {
      resolveRun({ stdout: Buffer.alloc(0), code: null, overflow: false, timedOut: false, unavailable: true })
      return
    }

    const chunks: Buffer[] = []
    let stdoutLength = 0
    let stderrLength = 0
    let overflow = false
    let timedOut = false
    let unavailable = false
    let failed = false

    const kill = () => {
      try { child.kill('SIGKILL') } catch { /* already exited */ }
    }
    const onAbort = () => kill()
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()

    child.on('error', () => {
      unavailable = true
      failed = true
      kill()
    })
    child.stdout?.on('error', () => {
      failed = true
      kill()
    })
    child.stderr?.on('error', () => {
      failed = true
      kill()
    })
    child.stdout?.on('data', (part: Buffer) => {
      if (failed || overflow || timedOut) return
      stdoutLength += part.length
      if (stdoutLength > maxStdout) {
        overflow = true
        kill()
        return
      }
      chunks.push(part)
    })
    child.stderr?.on('data', (part: Buffer) => {
      if (failed || overflow || timedOut) return
      stderrLength += part.length
      if (stderrLength > MAX_LOG_BYTES) {
        overflow = true
        kill()
      }
    })
    child.on('close', (code: number | null) => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) {
        reject(abortError(signal))
        return
      }
      resolveRun({
        stdout: Buffer.concat(chunks, stdoutLength),
        code,
        overflow,
        timedOut,
        unavailable: unavailable || failed,
      })
    })
  })
}

const inputSecurityArgs = [
  '-max_alloc', String(MAX_ALLOC),
  '-protocol_whitelist', 'file,pipe',
  '-format_whitelist', FORMAT_WHITELIST,
  // MOV's enable_drefs/use_absolute_path default to false, and passing those
  // private options explicitly makes Matroska/WebM reject the option.
  '-max_streams', '8', '-max_probe_packets', '256',
  '-probesize', String(5 * 1024 * 1024),
  '-analyzeduration', String(5_000_000),
  '-codec_whitelist', CODEC_WHITELIST,
  '-threads', '1', '-max_pixels', String(MAX_PIXELS),
]

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

function numberValue(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value.trim()) return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseProbe(raw: Buffer): VideoInfo | null {
  let parsed: unknown
  try { parsed = JSON.parse(raw.toString('utf8')) } catch { return null }
  const root = record(parsed)
  if (!root || !Array.isArray(root.streams) || root.streams.length < 1 || root.streams.length > 8) return null

  const video = root.streams
    .map(record)
    .find(stream => {
      if (!stream || stream.codec_type !== 'video') return false
      const disposition = record(stream.disposition)
      return !(disposition && Number(disposition.attached_pic) === 1)
    })
  if (!video || typeof video.codec_name !== 'string' || !CODEC_NAMES.has(video.codec_name)) return null

  const streamIndex = numberValue(video.index)
  if (streamIndex === null || !Number.isInteger(streamIndex) || streamIndex < 0 || streamIndex >= 8) return null
  const width = numberValue(video.width)
  const height = numberValue(video.height)
  if (width === null || height === null || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > MAX_PIXELS || height > MAX_PIXELS || width * height > MAX_PIXELS) return null

  const format = record(root.format) ?? {}
  const streamDuration = numberValue(video.duration)
  const formatDuration = numberValue(format.duration)
  const duration = streamDuration !== null && streamDuration > 0 ? streamDuration : formatDuration
  if (duration === null || duration <= 0 || duration > MAX_DURATION_SECONDS) return null
  const durationMs = Math.round(duration * 1000)
  if (!Number.isSafeInteger(durationMs) || durationMs < 1) return null
  return { stream: streamIndex, durationMs }
}

async function probe(input: string, signal: AbortSignal): Promise<VideoInfo | null> {
  const result = await run('ffprobe', [
    '-hide_banner', '-v', 'error',
    ...inputSecurityArgs,
    '-show_entries', 'format=duration:stream=index,codec_type,codec_name,width,height,duration:stream_disposition=attached_pic',
    '-of', 'json',
    '-i', input,
  ], signal, PROBE_TIMEOUT_MS, MAX_PROBE_OUTPUT)
  if (result.unavailable || result.timedOut || result.overflow || result.code !== 0) return null
  checkAbort(signal)
  return parseProbe(result.stdout)
}

function planStoryboard(durationMs: number) {
  // Whole-second intervals keep the FFmpeg select expression simple and bound
  // the number of tiles (and therefore sprite dimensions and bytes).
  const intervalMs = Math.max(
    MIN_INTERVAL_MS,
    Math.ceil(durationMs / MAX_TILES / 1000) * 1000,
  )
  const tileCount = Math.ceil(durationMs / intervalMs)
  if (tileCount < 1 || tileCount > MAX_TILES) return null
  const columns = Math.min(tileCount, MAX_COLUMNS)
  const rows = Math.ceil(tileCount / columns)
  return {
    intervalSeconds: intervalMs / 1000,
    intervalMs,
    tileCount,
    columns,
    rows,
    width: columns * TILE_WIDTH,
    height: rows * TILE_HEIGHT,
  }
}

function webpSize(data: Buffer): { width: number; height: number; animated: boolean } | null {
  if (data.length < 30 || data.toString('ascii', 0, 4) !== 'RIFF' ||
      data.toString('ascii', 8, 12) !== 'WEBP') return null
  const riffEnd = data.readUInt32LE(4) + 8
  if (riffEnd !== data.length) return null

  let offset = 12
  let chunks = 0
  let size: { width: number; height: number; animated: boolean } | null = null
  while (offset + 8 <= riffEnd && chunks < 16) {
    const type = data.toString('ascii', offset, offset + 4)
    const length = data.readUInt32LE(offset + 4)
    const start = offset + 8
    const end = start + length
    if (end > riffEnd) return null
    chunks++

    if (type === 'VP8X') {
      if (length < 10) return null
      const flags = data[start]
      size = {
        width: 1 + data.readUIntLE(start + 4, 3),
        height: 1 + data.readUIntLE(start + 7, 3),
        animated: (flags & 0x02) !== 0,
      }
    } else if (type === 'VP8 ') {
      if (length < 10 || data[start + 3] !== 0x9d || data[start + 4] !== 0x01 || data[start + 5] !== 0x2a) return null
      size ??= {
        width: data.readUInt16LE(start + 6) & 0x3fff,
        height: data.readUInt16LE(start + 8) & 0x3fff,
        animated: false,
      }
    } else if (type === 'VP8L') {
      if (length < 5 || data[start] !== 0x2f) return null
      const bits = data.readUInt32LE(start + 1)
      size ??= {
        width: 1 + (bits & 0x3fff),
        height: 1 + ((bits >>> 14) & 0x3fff),
        animated: false,
      }
    }
    offset = end + (length & 1)
  }
  if (!size || size.width < 1 || size.height < 1 || size.animated) return null
  return size
}

function timestamp(ms: number): string {
  const hours = Math.floor(ms / 3_600_000)
  const minutes = Math.floor(ms / 60_000) % 60
  const seconds = Math.floor(ms / 1000) % 60
  const millis = ms % 1000
  const pad = (value: number, length: number) => String(value).padStart(length, '0')
  return `${pad(hours, 2)}:${pad(minutes, 2)}:${pad(seconds, 2)}.${pad(millis, 3)}`
}

function buildVtt(
  durationMs: number,
  intervalMs: number,
  tileCount: number,
  columns: number,
): string {
  const cues: string[] = []
  for (let index = 0; index < tileCount; index++) {
    const start = index * intervalMs
    const end = Math.min(durationMs, start + intervalMs)
    if (end <= start) continue
    const x = (index % columns) * TILE_WIDTH
    const y = Math.floor(index / columns) * TILE_HEIGHT
    cues.push(
      `${timestamp(start)} --> ${timestamp(end)}\n` +
      `${SPRITE_NAME}#xywh=${x},${y},${TILE_WIDTH},${TILE_HEIGHT}`,
    )
  }
  if (!cues.length) return ''
  return `WEBVTT\n\n${cues.join('\n\n')}\n`
}

async function generateSprite(
  input: string,
  info: VideoInfo,
  plan: NonNullable<ReturnType<typeof planStoryboard>>,
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  const interval = plan.intervalSeconds
  const filter = [
    'setpts=PTS-STARTPTS',
    `select=isnan(prev_selected_t)+gt(floor(t/${interval})\\,floor(prev_selected_t/${interval}))`,
    `trim=end_frame=${plan.tileCount}`,
    `scale=${TILE_WIDTH}:${TILE_HEIGHT}:force_original_aspect_ratio=decrease:flags=bicubic,setsar=1`,
    `pad=${TILE_WIDTH}:${TILE_HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=black`,
    `tile=${plan.columns}x${plan.rows}`,
  ].join(',')

  const result = await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-xerror',
    ...inputSecurityArgs,
    '-filter_threads', '1', '-filter_complex_threads', '1',
    '-i', input,
    '-map', `0:${info.stream}`,
    '-an', '-sn', '-dn',
    '-vf', filter,
    '-frames:v', '1',
    '-c:v', 'libwebp', '-quality', '75',
    '-threads:v', '1',
    '-f', 'webp', 'pipe:1',
  ], signal, GENERATE_TIMEOUT_MS, MAX_SPRITE_BYTES)
  if (result.unavailable || result.timedOut || result.overflow || result.code !== 0) return undefined
  const sprite = result.stdout
  if (!sprite.length || sprite.length > MAX_SPRITE_BYTES) return undefined
  const size = webpSize(sprite)
  if (!size || size.width !== plan.width || size.height !== plan.height) return undefined
  return sprite
}

async function unchanged(input: string, before: BigIntStats): Promise<boolean> {
  try {
    const after = await lstat(input, { bigint: true })
    return after.isFile() && after.dev === before.dev && after.ino === before.ino &&
      after.size === before.size && after.mtimeNs === before.mtimeNs
  } catch {
    return false
  }
}

async function publish(outputDir: string, sprite: Buffer, vtt: string, signal: AbortSignal): Promise<void> {
  const directory = resolve(outputDir)
  await mkdir(directory, { recursive: true })
  checkAbort(signal)
  const token = `${process.pid}-${randomBytes(8).toString('hex')}`
  const targetImage = join(directory, SPRITE_NAME)
  const targetVtt = join(directory, VTT_NAME)
  const tempImage = join(directory, `.${SPRITE_NAME}.${token}.tmp`)
  const tempVtt = join(directory, `.${VTT_NAME}.${token}.tmp`)
  try {
    await writeFile(tempImage, sprite, { flag: 'wx' })
    await writeFile(tempVtt, Buffer.from(vtt, 'utf8'), { flag: 'wx' })
    checkAbort(signal)
    await rename(tempImage, targetImage)
    await rename(tempVtt, targetVtt)
  } finally {
    await unlink(tempImage).catch(() => {})
    await unlink(tempVtt).catch(() => {})
  }
}

/**
 * Render `storyboard.webp` and `storyboard.vtt` into `outputDir` from a local
 * video file. Returns the relative `storyboard.vtt` name on success, or
 * undefined when the optional rendition is unsupported or cannot be produced.
 * Aborting rejects with an AbortError and never publishes partial outputs.
 */
export async function renderStoryboard(
  input: string,
  outputDir: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  checkAbort(signal)
  if (typeof input !== 'string' || typeof outputDir !== 'string' ||
      !input || !outputDir || input.includes('\0') || outputDir.includes('\0')) return undefined
  const inputPath = resolve(input)

  let source: BigIntStats
  try {
    source = await lstat(inputPath, { bigint: true })
  } catch {
    checkAbort(signal)
    return undefined
  }
  if (!source.isFile() || source.size <= 0n || source.size > MAX_INPUT_BYTES) return undefined
  checkAbort(signal)

  const info = await probe(inputPath, signal)
  if (!info) return undefined
  const plan = planStoryboard(info.durationMs)
  if (!plan) return undefined

  const sprite = await generateSprite(inputPath, info, plan, signal)
  if (!sprite) return undefined
  const vtt = buildVtt(info.durationMs, plan.intervalMs, plan.tileCount, plan.columns)
  if (!vtt || Buffer.byteLength(vtt) > MAX_LOG_BYTES) return undefined
  checkAbort(signal)
  if (!await unchanged(inputPath, source)) return undefined

  await publish(outputDir, sprite, vtt, signal)
  return VTT_NAME
}
