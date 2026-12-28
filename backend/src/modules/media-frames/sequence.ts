import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { mediaConfig } from '../../config/media.js'
import { parseApng, PNG_IHDR_END, type ApngPlan } from './sequence-apng.js'
import { type AvifProbe, MAX_PROBE_PACKETS, MAX_PROBE_STREAMS, parseAvifTrack, parseAvifProbe } from './sequence-avif.js'
import { MAX_INPUT_PIXELS } from './still.js'
import { maxImageBytes, maxDecodedPixels, maxAnimationFrames, planTimeline, previewEdge } from './timeline.js'
import type { Frame } from './types.js'

const MAX_ALLOC_BYTES = 67_108_864
const MAX_PROBE_OUTPUT_BYTES = 262_144
const PROBE_TIMEOUT_MS = 10_000
const DECODE_TIMEOUT_MS = 20_000
const SEQUENCE_BUDGET_MS = 30_000
const COLOUR_STEP_TIMEOUT_SECONDS = 5
const MS_PER_SECOND = 1000
const COLOUR_CONVERSION_BUDGET_MS = 2 * COLOUR_STEP_TIMEOUT_SECONDS * MS_PER_SECOND
const DECODER_ALIGNMENT_PIXELS = 64
const PIPELINE_HEADROOM_FRAMES = 4
const RGBA_CHANNELS = 4
const SWAPPED_EXIF_ORIENTATION = 5
const QUARTER_TURN_DEGREES = 90
const QUARTER_TURN_TOLERANCE = 0.001
const PIPE_INPUT = ['-i', 'pipe:0']

type Plan = (ApngPlan & { stream: 0; alphaStream?: undefined }) | (AvifPlan & { pngColours?: undefined })
type Size = { width: number; height: number }
type AvifPlan = Omit<AvifProbe, 'sideData'> & Size & { orientation: 1 }
type RunResult = { data: Buffer; code: number | null; overflow: boolean; unavailable: boolean; timedOut: boolean }
type RunOptions = { input: Buffer; signal: AbortSignal; args: string[]; maxOutput: number; milliseconds: number }

function invalid(): never { throw new Error('invalid or unsupported image sequence') }
function abortError(): Error { return new Error('image sequence aborted') }
function checkAbort(signal: AbortSignal): void { if (signal.aborted) throw abortError() }

// WHY: libavcodec may validate aligned buffer dimensions, not only the visible canvas.
function decoderPixels({ width, height }: Size): number {
  const align = (length: number) => Math.ceil(length / DECODER_ALIGNMENT_PIXELS) * DECODER_ALIGNMENT_PIXELS
  return Math.min(MAX_INPUT_PIXELS, align(width) * align(height))
}

function killChild(child: ReturnType<typeof spawn>): void {
  child.stdin?.destroy()
  try { child.kill('SIGKILL') } catch { return }
}

// WHY: Keep the slot until the pipe-only child exits, including on abort, timeout and overflow.
function collectChild(child: ReturnType<typeof spawn>, { input, signal, maxOutput, milliseconds }: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    let length = 0
    let overflow = false
    let unavailable = false
    let timedOut = false
    const chunks: Buffer[] = []
    const stop = () => killChild(child)
    const timer = setTimeout(() => { timedOut = true; stop() }, milliseconds)
    timer.unref()
    signal.addEventListener('abort', stop, { once: true })
    child.on('error', () => { unavailable = true })
    child.stdin?.on('error', () => undefined)
    child.stdout?.on('error', stop)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (overflow || signal.aborted || timedOut) return
      if (chunk.length > maxOutput - length) { overflow = true; stop(); return }
      length += chunk.length
      chunks.push(chunk)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', stop)
      if (signal.aborted) return reject(abortError())
      resolve({ data: Buffer.concat(chunks, length), code, overflow, unavailable, timedOut })
    })
    if (signal.aborted) return stop()
    try { child.stdin?.end(input) } catch { stop() }
  })
}

async function run(program: 'ffmpeg' | 'ffprobe', options: RunOptions): Promise<RunResult> {
  checkAbort(options.signal)
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(program, options.args, { stdio: ['pipe', 'pipe', 'ignore'],
      env: { PATH: mediaConfig.executablePath ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' } })
  } catch { return { data: Buffer.alloc(0), code: null, overflow: false, unavailable: true, timedOut: false } }
  return await collectChild(child, options)
}

function decoderInputArgs(format: 'mov' | 'apng', maxPixels: number): string[] {
  const common = ['-v', 'error', '-max_alloc', String(MAX_ALLOC_BYTES), '-protocol_whitelist', format === 'apng' ? 'file,pipe' : 'pipe', '-format_whitelist', format]
  const threadsAndPixels = ['-threads', '1', '-max_pixels', String(maxPixels)]
  if (format === 'apng') return [...common, '-codec_whitelist', 'apng', ...threadsAndPixels,
    '-ignore_loop', '1', '-default_fps', '10', '-noautorotate', '-f', format]
  return [...common, '-enable_drefs', '0', '-use_absolute_path', '0',
    '-max_streams', String(MAX_PROBE_STREAMS), '-max_probe_packets', String(MAX_PROBE_PACKETS), '-fpsprobesize', '0', '-analyzeduration', '1',
    '-codec_whitelist', 'av1,libdav1d,libaom-av1', ...threadsAndPixels, '-f', format]
}

function readRotations(sideData: unknown): number[] {
  if (!Array.isArray(sideData)) return []
  return sideData.flatMap((side: unknown) => {
    if (typeof side !== 'object' || side === null || Array.isArray(side)) invalid()
    if (!('rotation' in side) || side.rotation === undefined) return []
    if (typeof side.rotation !== 'number') invalid()
    return [side.rotation]
  })
}

function avifDisplaySize({ width, height }: Size, sideData: unknown): Size {
  const rotations = readRotations(sideData)
  const turns = (rotations.at(0) ?? 0) / QUARTER_TURN_DEGREES
  const rounded = Math.round(turns)
  if (rotations.length > 1 || !Number.isFinite(turns) || Math.abs(turns - rounded) > QUARTER_TURN_TOLERANCE) invalid()
  // WHY: FFmpeg applies the display matrix itself; only the output size changes here.
  return Math.abs(rounded) % 2 === 1 ? { width: height, height: width } : { width, height }
}

function normalizeAvifTimeline({ frames, duration }: AvifProbe): number {
  const origin = frames[0].start
  let previousStart = -Infinity
  for (const frame of frames) {
    frame.start -= origin
    if (!Number.isFinite(frame.start) || !Number.isFinite(frame.duration) || frame.duration <= 0 || frame.start <= previousStart) invalid()
    previousStart = frame.start
  }
  const last = frames.at(-1) ?? invalid()
  const visibleEnd = last.start + last.duration
  return Number.isFinite(duration) && duration > 0 ? Math.max(duration, visibleEnd) : visibleEnd
}

async function planAvif(input: Buffer, signal: AbortSignal): Promise<AvifPlan | null> {
  const track = parseAvifTrack(input)
  if (!track) return null
  const entries = 'stream=index,id,codec_name,codec_type,width,height,pix_fmt,color_primaries,color_transfer,nb_frames,time_base,duration:' +
    'stream_side_data=rotation:packet=stream_index,pts,duration'
  const result = await run('ffprobe', {
    args: [...decoderInputArgs('mov', decoderPixels(track)), '-read_intervals', `%+#${MAX_PROBE_PACKETS}`,
      '-show_streams', '-show_packets', '-show_entries', entries, '-of', 'json', ...PIPE_INPUT],
    input, signal, maxOutput: MAX_PROBE_OUTPUT_BYTES, milliseconds: PROBE_TIMEOUT_MS,
  })
  checkAbort(signal)
  if (result.unavailable || result.timedOut) return null
  if (result.code !== 0 || result.overflow) invalid()
  const probe = parseAvifProbe(result.data, track)
  const duration = normalizeAvifTimeline(probe)
  return { ...avifDisplaySize(track, probe.sideData), duration, orientation: 1,
    frames: probe.frames, stream: probe.stream, alphaStream: probe.alphaStream }
}

const EXIF_FILTERS: Readonly<Partial<Record<number, string[]>>> = {
  2: ['hflip'], 3: ['hflip', 'vflip'], 4: ['vflip'], 5: ['transpose=clock', 'hflip'],
  6: ['transpose=clock'], 7: ['transpose=clock', 'vflip'], 8: ['transpose=cclock'],
}

function targets(plan: Plan): number[] {
  const planes = plan.alphaStream === undefined ? 1 : 2
  const pixelFrames = Math.floor(maxDecodedPixels / (decoderPixels(plan) * planes))
  // WHY: Leave room for the decoder pipeline even when sampling only the opening frame.
  if (pixelFrames <= PIPELINE_HEADROOM_FRAMES) return []
  const limit = Math.min(plan.frames.length, Math.floor(maxAnimationFrames / planes) - PIPELINE_HEADROOM_FRAMES,
    pixelFrames - PIPELINE_HEADROOM_FRAMES)
  return planTimeline({ frames: plan.frames, duration: plan.duration, limit })
}

function previewSize(plan: Plan): Size {
  const swapped = plan.orientation >= SWAPPED_EXIF_ORIENTATION
  const sourceWidth = swapped ? plan.height : plan.width
  const sourceHeight = swapped ? plan.width : plan.height
  const scale = Math.min(1, previewEdge / Math.max(sourceWidth, sourceHeight))
  return { width: Math.max(1, Math.round(sourceWidth * scale)), height: Math.max(1, Math.round(sourceHeight * scale)) }
}

function buildFilters(plan: Plan, { selected, width, height }: Size & { selected: number[] }): string[] {
  const selection = `select=${selected.map(index => `eq(n\\,${index})`).join('+')}`
  const transform = [...(EXIF_FILTERS[plan.orientation] ?? []), `scale=${width}:${height}:flags=bicubic`, 'format=rgba'].join(',')
  if (plan.alphaStream === undefined) return ['-map', `0:${plan.stream}`, '-vf', `${selection},${transform}`]
  return ['-filter_complex_threads', '1', '-filter_complex',
    `[0:${plan.stream}]${selection},format=rgba[c];[0:${plan.alphaStream}]${selection},format=gray[a];[c][a]alphamerge,${transform}[v]`, '-map', '[v]']
}

// WHY: FFmpeg preserves PNG channel values without applying ICC/gamma; convert each small composited frame instead.
async function apngToSrgb(rgba: Buffer, { width, height, colours, signal }: Size & { colours: Buffer[]; signal: AbortSignal }): Promise<Buffer> {
  checkAbort(signal)
  const png = await sharp(rgba, { raw: { width, height, channels: RGBA_CHANNELS } }).png().timeout({ seconds: COLOUR_STEP_TIMEOUT_SECONDS }).toBuffer()
  checkAbort(signal)
  const withColour = Buffer.concat([png.subarray(0, PNG_IHDR_END), ...colours, png.subarray(PNG_IHDR_END)])
  const converted = await sharp(withColour, { limitInputPixels: MAX_INPUT_PIXELS }).toColourspace('srgb').ensureAlpha().raw()
    .timeout({ seconds: COLOUR_STEP_TIMEOUT_SECONDS }).toBuffer()
  checkAbort(signal)
  if (converted.length !== rgba.length) invalid()
  return converted
}

function completeFrames(result: RunResult, frameBytes: number): number {
  if (result.unavailable) return 0
  if (result.overflow || result.data.length % frameBytes !== 0) invalid()
  const complete = result.data.length / frameBytes
  if (complete === 0 && !result.timedOut) invalid()
  return complete
}

type DecodeRequest = Size & { plan: Plan; selected: number[]; input: Buffer; signal: AbortSignal; stopAt: number }

async function collectFrames(result: RunResult, { width, height, plan, selected, signal, stopAt }: DecodeRequest): Promise<Frame[]> {
  const frameBytes = width * height * RGBA_CHANNELS
  const complete = completeFrames(result, frameBytes)
  const frames: Frame[] = []
  const colours = plan.pngColours ?? []
  for (let index = 0; index < complete; index++) {
    // WHY: Don't start the two bounded colour steps if they would consume the fallback budget.
    if (colours.length > 0 && performance.now() + COLOUR_CONVERSION_BUDGET_MS > stopAt) break
    const raw = Buffer.from(result.data.subarray(index * frameBytes, (index + 1) * frameBytes))
    const rgba = colours.length > 0 ? await apngToSrgb(raw, { width, height, colours, signal }) : raw
    checkAbort(signal)
    const selectedIndex = selected.at(index) ?? invalid()
    const plannedFrame = plan.frames.at(selectedIndex) ?? invalid()
    frames.push({ rgba, width, height, time: Math.max(0, Math.min(1, plannedFrame.start / plan.duration)),
      timestampMs: Math.max(0, Math.round(plannedFrame.start * MS_PER_SECOND)) })
  }
  return frames
}

async function decodeSequence(request: DecodeRequest): Promise<Frame[]> {
  const { input, signal, plan, selected, width, height } = request
  const inputArgs = decoderInputArgs(plan.pngColours ? 'apng' : 'mov', decoderPixels(plan))
  // WHY: APNG demuxers in some FFmpeg releases require seekable input.
  const directory = plan.pngColours ? await mkdtemp(join(tmpdir(), '9drive-apng-')) : undefined
  try {
    const path = directory === undefined ? undefined : join(directory, 'input.png')
    if (path !== undefined) await writeFile(path, input, { mode: 0o600, signal })
    checkAbort(signal)
    const result = await run('ffmpeg', {
      args: [...inputArgs, '-nostdin', ...(path !== undefined ? ['-i', path] : PIPE_INPUT), '-filter_threads', '1', ...buildFilters(plan, request), '-an', '-sn', '-dn',
        '-fps_mode', 'passthrough', '-frames:v', String(selected.length), '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', 'rgba', '-f', 'rawvideo', 'pipe:1'],
      input: path !== undefined ? Buffer.alloc(0) : input, signal, maxOutput: width * height * RGBA_CHANNELS * selected.length, milliseconds: DECODE_TIMEOUT_MS,
    })
    checkAbort(signal)
    return await collectFrames(result, request)
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
}

export async function sequenceFrames(input: Buffer, { mime, signal }: { mime: string; signal: AbortSignal }): Promise<Frame[]> {
  const stopAt = performance.now() + SEQUENCE_BUDGET_MS
  checkAbort(signal)
  if (mime !== 'image/png' && mime !== 'image/avif') return []
  if (input.length > maxImageBytes) invalid()
  const apng = mime === 'image/png' ? parseApng(input) : null
  const plan: Plan | null = mime === 'image/avif' ? await planAvif(input, signal) : apng && { ...apng, stream: 0 }
  checkAbort(signal)
  if (!plan || plan.frames.length < 2) return []
  const selected = targets(plan)
  if (selected.length === 0) return []
  return await decodeSequence({ ...previewSize(plan), plan, selected, input, signal, stopAt })
}
