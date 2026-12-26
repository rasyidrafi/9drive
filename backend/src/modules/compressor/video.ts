import { mediaConfig } from '../../config/media.js'
import { maxVideoBytes, savesEnough } from '../compression/policy.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, lstat, mkdtemp, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { CompressionEngineOptions, CompressionEngineResult } from './engine.js'
import { inspectVideoContainer } from './video-container.js'
import { ANNEX_B_START, eligible, MAX_PIXELS, MAX_STREAMS, NAL_TYPE_MASK, parseFrameReport, parseX264Sei, sameOutput, SEI_NAL_TYPE, TIME_TOLERANCE_SECONDS } from './video-probe.js'
import type { FrameReport, Probe, RecordValue } from './video-probe.js'

const MAX_ALLOC_BYTES = 67_108_864
const PROBE_BYTES = 1_048_576
const FRAME_REPORT_BYTES = 16_777_216
const PACKET_REPORT_BYTES = 33_554_432
const STDERR_BYTES = 65_536
const PROBE_TIMEOUT_MS = 30_000
const SCAN_TIMEOUT_MS = 1_800_000
const ENCODE_TIMEOUT_MS = 7_200_000
const ENCODE_REPORT_BYTES = 1024

type VideoSource = { path: string; signal: AbortSignal }
type RunOptions = {
  program: 'ffmpeg' | 'ffprobe'; signal: AbortSignal; timeoutMs: number; maxOutputBytes: number
  consume?: (part: Buffer) => boolean
}


function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('video compression aborted', { cause: signal.reason })
}

// WHY: Wait for close even after SIGKILL so another job cannot overlap the child.
async function run(args: string[], { program, signal, timeoutMs, maxOutputBytes, consume }: RunOptions): Promise<{
    code: number | null; output: string; overflow: boolean; refused: boolean; reportedError: boolean
  }> {
  aborted(signal)
  return await new Promise((resolveRun, reject) => {
    const child = spawn(program, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: mediaConfig.executablePath ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    })
    let error: Error | undefined, overflow = false, refused = false, timedOut = false, length = 0, errorLength = 0
    const chunks: Buffer[] = []
    const kill = () => { try { child.kill('SIGKILL') } catch { return } }
    const onAbort = () => kill()
    const timer = setTimeout(() => { timedOut = true; kill() }, timeoutMs)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    child.on('error', cause => { error = cause })
    child.stdout.on('error', cause => { error = cause; kill() })
    child.stderr.on('error', cause => { error = cause; kill() })
    child.stderr.on('data', (part: Buffer) => {
      errorLength += part.length
      if (errorLength > STDERR_BYTES) { overflow = true; kill() }
    })
    child.stdout.on('data', (part: Buffer) => {
      length += part.length
      if (length > maxOutputBytes) { overflow = true; kill() }
      else if (consume) { if (!consume(part)) { refused = true; kill() } }
      else chunks.push(part)
    })
    child.on('close', code => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      if (signal.aborted) return reject(new Error('video compression aborted', { cause: signal.reason }))
      if (error) return reject(error)
      if (timedOut) return reject(new Error(`${program} timed out`))
      resolveRun({ code, output: Buffer.concat(chunks).toString('utf8'), overflow, refused, reportedError: errorLength > 0 })
    })
    if (signal.aborted) onAbort()
  })
}

const inputArgs = (path: string) => [
  '-v', 'error', '-max_alloc', String(MAX_ALLOC_BYTES), '-protocol_whitelist', 'file,pipe',
  '-format_whitelist', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_streams', String(MAX_STREAMS), '-max_probe_packets', '256', '-fpsprobesize', '0',
  '-codec_whitelist', 'h264,aac', '-threads', '2', '-max_pixels', String(MAX_PIXELS),
  '-f', 'mov', '-i', path,
]

async function probe(path: string, signal: AbortSignal): Promise<Probe | null> {
  const result = await run([...inputArgs(path), '-show_format', '-show_streams', '-show_chapters', '-show_data_hash', 'sha256', '-of', 'json'],
    { program: 'ffprobe', signal, timeoutMs: PROBE_TIMEOUT_MS, maxOutputBytes: PROBE_BYTES })
  if (result.code !== 0 || result.overflow || result.reportedError) return null
  try { return JSON.parse(result.output) as Probe } catch { return null }
}


const MAX_NAL_UNITS = 2_000_000
const IDR_SLICE = 5, SEQUENCE_PARAMETER_SET = 7, PICTURE_PARAMETER_SET = 8, ACCESS_UNIT_DELIMITER = 9, FILLER_DATA = 12
const SAFE_NAL_TYPES = new Set([1, IDR_SLICE, SEI_NAL_TYPE, SEQUENCE_PARAMETER_SET, PICTURE_PARAMETER_SET, ACCESS_UNIT_DELIMITER, FILLER_DATA])
const ANNEX_B_OVERHEAD_BYTES = 1_048_576
const SEI_REPORT_BYTES = 1_048_576

// WHY: ffprobe frame side data does not expose every AVC payload.
async function hasSafeNals({ path, signal }: VideoSource, size: number): Promise<boolean> {
  let tail = Buffer.alloc(0), count = 0
  const result = await run(['-nostdin', ...inputArgs(path), '-map', '0:v:0', '-c:v', 'copy',
    '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', 'pipe:1'], {
    program: 'ffmpeg', signal, timeoutMs: SCAN_TIMEOUT_MS,
    maxOutputBytes: Math.min(size * 2 + ANNEX_B_OVERHEAD_BYTES, Number(maxVideoBytes) * 2),
    consume: part => {
      const data = Buffer.concat([tail, part])
      let from = 0, pos: number
      while ((pos = data.indexOf(ANNEX_B_START, from)) !== -1 && pos + ANNEX_B_START.length < data.length) {
        const header = pos + ANNEX_B_START.length
        const nal = data.readUInt8(header) & NAL_TYPE_MASK
        if (++count > MAX_NAL_UNITS || !SAFE_NAL_TYPES.has(nal)) return false
        from = header + 1
      }
      tail = Buffer.from(data.subarray(Math.max(0, data.length - ANNEX_B_START.length)))
      return true
    },
  })
  if (result.refused || result.overflow) return false
  if (result.code !== 0 || result.reportedError) throw new Error('video bitstream scan failed')
  return count > 0
}

// WHY: The generic SEI label cannot distinguish x264 identification from captions or HDR.
async function x264Sei(path: string, signal: AbortSignal): Promise<string[] | null> {
  const parts: Buffer[] = []
  const result = await run(['-nostdin', ...inputArgs(path), '-map', '0:v:0', '-c:v', 'copy',
    '-bsf:v', 'h264_mp4toannexb,filter_units=pass_types=6', '-f', 'h264', 'pipe:1'],
  { program: 'ffmpeg', signal, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: SEI_REPORT_BYTES,
    consume: part => { parts.push(part); return true } })
  if (result.overflow) return null
  if (result.code !== 0 || result.reportedError) throw new Error('video SEI scan failed')
  return parseX264Sei(Buffer.concat(parts))
}

// WHY: Stream-level probes miss changes to individual frames and timestamps.
async function frameTimes({ path, signal }: VideoSource, stream: RecordValue): Promise<FrameReport | null> {
  const result = await run([...inputArgs(path), '-select_streams', 'v:0', '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp_time,width,height,pix_fmt,interlaced_frame,repeat_pict,color_range,color_space,color_primaries,color_transfer:frame_side_data=side_data_type',
    '-of', 'compact=p=1'], { program: 'ffprobe', signal, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: FRAME_REPORT_BYTES })
  if (result.code !== 0 || result.overflow || result.reportedError) return null
  return parseFrameReport(result.output, stream)
}

// WHY: AAC packet checks must also cover timestamps and encoder priming.
async function audioPacketHash(path: string, signal: AbortSignal): Promise<string | null> {
  const result = await run([...inputArgs(path), '-select_streams', 'a', '-show_packets',
    '-show_data_hash', 'sha256', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,data_hash',
    '-of', 'compact=p=1'], { program: 'ffprobe', signal, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: PACKET_REPORT_BYTES })
  if (result.code !== 0 || result.overflow || result.reportedError || !result.output) return null
  for (const line of result.output.split('\n')) {
    if (line && (!line.startsWith('packet|') || !line.includes('|data_hash=SHA256:'))) return null
  }
  return createHash('sha256').update(result.output).digest('hex')
}

function hasOnlyFirstFrameSei(report: FrameReport | null, count: number): report is FrameReport {
  return report !== null && report.sei[0] === count && report.sei.slice(1).every(value => value === 0)
}

async function probeSource({ path, signal }: VideoSource, size: number): Promise<Probe | null> {
  const container = await inspectVideoContainer(path, size)
  aborted(signal)
  if (!container) return null
  const before = await probe(path, signal)
  if (!before || !eligible(before, container)) return null
  if (!await hasSafeNals({ path, signal }, size)) return null
  return before
}

async function inspectSource({ path, signal }: VideoSource, size: number) {
  const before = await probeSource({ path, signal }, size)
  if (!before) return null
  const originalSei = await originalSeiHashes({ path, signal })
  if (!originalSei) return null
  const streams = before.streams
  const video = streams?.find(stream => stream.codec_type === 'video')
  if (!streams || !video) return null
  const originalFrames = await frameTimes({ path, signal }, video)
  if (!hasOnlyFirstFrameSei(originalFrames, originalSei.length)) return null
  const hasAudio = streams.some(stream => stream.codec_type === 'audio')
  const audioHash = hasAudio ? await audioPacketHash(path, signal) : null
  if (hasAudio && audioHash === null) return null
  return { before, video, originalFrames, originalSei, audioHash }
}

async function originalSeiHashes({ path, signal }: VideoSource): Promise<string[] | null> {
  const hashes = await x264Sei(path, signal)
  return hashes && hashes.length <= 1 ? hashes : null
}

function sameFrameTimes(before: FrameReport, after: FrameReport): boolean {
  return after.times.length === before.times.length &&
    !after.times.some((time, index) => {
      const originalTime = before.times.at(index)
      return originalTime === undefined || Math.abs(time - originalTime) > TIME_TOLERANCE_SECONDS
    })
}

async function preservesSource({ path, signal }: VideoSource, source: NonNullable<Awaited<ReturnType<typeof inspectSource>>>): Promise<boolean> {
  const { before, video, originalFrames, originalSei, audioHash } = source
  const after = await probe(path, signal)
  if (!after || !sameOutput(before, after)) return false
  const newFrames = await frameTimes({ path, signal }, video)
  if (!newFrames || !sameFrameTimes(originalFrames, newFrames) ||
      !hasOnlyFirstFrameSei(newFrames, originalSei.length + 1)) return false
  const newSei = await x264Sei(path, signal)
  if (!newSei || newSei.length !== originalSei.length + 1 || originalSei.some(hash => !newSei.includes(hash))) return false
  return audioHash === null || await audioPacketHash(path, signal) === audioHash
}

async function assertUnchanged(path: string, source: BigIntStats): Promise<void> {
  const current = await lstat(path, { bigint: true })
  if (!current.isFile() || source.dev !== current.dev || source.ino !== current.ino ||
      source.size !== current.size || source.mtimeNs !== current.mtimeNs || source.ctimeNs !== current.ctimeNs) {
    throw new Error('video input changed during compression')
  }
}

// WHY: FFmpeg's near-limit -fs and per-allocation -max_alloc still require worker quotas.
async function encodeVideo({ path, signal }: VideoSource, { partial, size }: { partial: string; size: number }): Promise<void> {
  const result = await run(['-nostdin', '-y', '-xerror', '-filter_threads', '1', '-filter_complex_threads', '1',
    '-noautorotate', ...inputArgs(path), '-map', '0', '-map_metadata', '0', '-map_chapters', '0',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-threads:v', '2', '-udu_sei', '1',
    '-c:a', 'copy', '-fps_mode', 'passthrough', '-movflags', '+faststart', '-fs', String(size), '-f', 'mp4', partial],
  { program: 'ffmpeg', signal, timeoutMs: ENCODE_TIMEOUT_MS, maxOutputBytes: ENCODE_REPORT_BYTES })
  if (result.code !== 0 || result.overflow || result.reportedError) throw new Error('video encoder failed')
}

export async function compressVideo(input: string, { output, signal }: CompressionEngineOptions): Promise<CompressionEngineResult> {
  aborted(signal)
  input = resolve(input); output = resolve(output)
  if (input === output) throw new Error('video input and output must differ')
  const source = await lstat(input, { bigint: true })
  if (!source.isFile() || source.size <= BigInt(0) || source.size > maxVideoBytes) return 'unsupported'
  return await compressRegularFile({ path: input, signal }, { output, source })
}

async function compressRegularFile(input: VideoSource, { output, source }: { output: string; source: BigIntStats }): Promise<CompressionEngineResult> {
  const size = Number(source.size)
  const original = await inspectSource(input, size)
  if (!original) return 'unsupported'
  const work = await mkdtemp(join(dirname(output), '.video-compress-'))
  const partial = join(work, 'output.mp4')
  let published = false
  try {
    await encodeVideo(input, { partial, size })
    const outputStat = await stat(partial, { bigint: true })
    if (!savesEnough(source.size, outputStat.size)) return 'insufficient'
    if (!await preservesSource({ path: partial, signal: input.signal }, original)) return 'unsupported'
    await assertUnchanged(input.path, source)
    aborted(input.signal)
    // WHY: A hard link publishes atomically without replacing an existing output.
    await link(partial, output)
    published = true
    aborted(input.signal)
    return 'encoded'
  } catch (error) {
    if (published && input.signal.aborted) await unlink(output).catch(() => undefined)
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
