import type { SkipDetail } from '../compression/skip.js'
import { cappedRate, decoderList, fpsFilter, outputFps, videoTimeoutMs } from '../compression/video-policy.js'
import { mediaConfig } from '../../config/media.js'
import { maxVideoBytes, acceptsOutputSize } from '../compression/policy.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { link, lstat, mkdtemp, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { CompressionEngineOptions, CompressionEngineResult } from './engine.js'
import { inspectVideoContainer } from './video-container.js'
import { ANNEX_B_START, probeIssue, MAX_PIXELS, MAX_STREAMS, NAL_TYPE_MASK, frameReader, parseEncoderSei, sameOutput, SEI_NAL_TYPE, TIME_TOLERANCE_SECONDS } from './video-probe.js'
import type { FrameReport, Probe, RecordValue } from './video-probe.js'

const MAX_ALLOC_BYTES = 67_108_864
const PROBE_BYTES = 1_048_576
const FRAME_REPORT_BYTES = 1_073_741_824
const PACKET_REPORT_BYTES = 536_870_912
const STDERR_BYTES = 65_536
const PROBE_TIMEOUT_MS = 30_000
const SCAN_TIMEOUT_MS = videoTimeoutMs
const ENCODE_TIMEOUT_MS = videoTimeoutMs
const ENCODE_REPORT_BYTES = 1024

type VideoSource = { path: string; signal: AbortSignal; onSkip?: (detail: SkipDetail) => void }
function rejectSource(input: VideoSource, code: SkipDetail): null {
  input.onSkip?.(code)
  return null
}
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
  '-codec_whitelist', decoderList, '-threads', '2', '-max_pixels', String(MAX_PIXELS),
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
async function encoderSei({ path, signal }: VideoSource, hevc = false): Promise<string[] | null> {
  const parts: Buffer[] = []
  const result = await run(['-nostdin', ...inputArgs(path), '-map', '0:v:0', '-c:v', 'copy',
    '-bsf:v', hevc ? 'hevc_mp4toannexb,filter_units=pass_types=39|40' : 'h264_mp4toannexb,filter_units=pass_types=6', '-f', hevc ? 'hevc' : 'h264', 'pipe:1'],
  { program: 'ffmpeg', signal, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: SEI_REPORT_BYTES,
    consume: part => { parts.push(part); return true } })
  if (result.overflow) return null
  if (result.code !== 0 || result.reportedError) throw new Error('video SEI scan failed')
  return parseEncoderSei(Buffer.concat(parts), hevc)
}

function lineReader(accept: (line: string) => boolean) {
  let tail = ''
  const maxLineBytes = 65_536
  function consume(part: Buffer) {
    const lines = (tail + part.toString('latin1')).split('\n')
    tail = lines.pop() ?? ''
    return tail.length <= maxLineBytes && lines.every(line => !line || accept(line))
  }
  return { consume, complete: () => tail === '' }
}

async function frameTimes({ path, signal }: VideoSource, stream: RecordValue): Promise<FrameReport | null> {
  const frames = frameReader(stream)
  const reader = lineReader(frames.accept)
  const result = await run([...inputArgs(path), '-select_streams', 'v:0', '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp_time,width,height,pix_fmt,interlaced_frame,repeat_pict,color_range,color_space,color_primaries,color_transfer:frame_side_data=side_data_type',
    '-of', 'compact=p=1'], { program: 'ffprobe', signal, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: FRAME_REPORT_BYTES, consume: reader.consume })
  if (result.code !== 0 || result.overflow || result.reportedError) return null
  return !result.refused && reader.complete() && frames.report.times.length ? frames.report : null
}

// WHY: AAC packet checks must also cover timestamps and encoder priming.
async function audioPacketHash(path: string, signal: AbortSignal): Promise<string | null> {
  const hash = createHash('sha256')
  let packets = 0
  const reader = lineReader(line => {
    if (!line.startsWith('packet|') || !line.includes('|data_hash=SHA256:')) return false
    hash.update(line).update('\n')
    packets++
    return true
  })
  const result = await run([...inputArgs(path), '-select_streams', 'a', '-show_packets',
    '-show_data_hash', 'sha256', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,data_hash',
    '-of', 'compact=p=1'], { program: 'ffprobe', signal, timeoutMs: SCAN_TIMEOUT_MS, maxOutputBytes: PACKET_REPORT_BYTES, consume: reader.consume })
  if (result.code !== 0 || result.overflow || result.refused || result.reportedError || !reader.complete() || !packets) return null
  return hash.digest('hex')
}

async function probeSource(input: VideoSource, size: number): Promise<Probe | null> {
  const { path, signal } = input
  const container = await inspectVideoContainer(path, size)
  aborted(signal)
  if (typeof container === 'string') return rejectSource(input, container)
  const before = await probe(path, signal)
  if (!before) return rejectSource(input, 'VIDEO_PROBE')
  const issue = probeIssue(before, container)
  if (issue) return rejectSource(input, issue)
  return before
}

async function inspectSource(input: VideoSource, size: number) {
  const before = await probeSource(input, size)
  if (!before) return null
  const video = before.streams?.find(stream => stream.codec_type === 'video')
  if (!video) return rejectSource(input, 'VIDEO_TRACKS')
  if (video.codec_name === 'h264' && !await hasSafeNals(input, size)) return rejectSource(input, 'VIDEO_BITSTREAM')
  const frames = await inspectFrames(input, video)
  if (!frames) return null
  const audio = await inspectAudio(input, before)
  if (!audio) return null
  return { before, video, ...frames, ...audio }
}

async function inspectFrames(input: VideoSource, video: RecordValue) {
  const originalSei = await originalSeiHashes(input, video)
  if (!originalSei) return rejectSource(input, 'VIDEO_SEI')
  const originalFrames = await frameTimes(input, video)
  if (!originalFrames || originalFrames.sei !== originalSei.length) return rejectSource(input, 'VIDEO_FRAMES')
  return { originalFrames, originalSei: video.codec_name === 'hevc' ? [] : originalSei }
}

async function inspectAudio(input: VideoSource, before: Probe) {
  const audio = before.streams?.find(stream => stream.codec_type === 'audio')
  const copyAudio = audio?.codec_name === 'aac'
  const audioHash = copyAudio ? await audioPacketHash(input.path, input.signal) : null
  if (copyAudio && audioHash === null) return rejectSource(input, 'VIDEO_AUDIO_PACKETS')
  return { audioHash, audioDuration: audio && !copyAudio ? Number(audio.duration) : null }
}

async function originalSeiHashes(input: VideoSource, video: RecordValue): Promise<string[] | null> {
  if (video.codec_name !== 'h264' && video.codec_name !== 'hevc') return []
  const hashes = await encoderSei(input, video.codec_name === 'hevc')
  return hashes && hashes.length <= 1 ? hashes : null
}

function sameFrameTimes(before: FrameReport, after: FrameReport): boolean {
  return after.times.length === before.times.length &&
    !after.times.some((time, index) => {
      const originalTime = before.times.at(index)
      return originalTime === undefined || Math.abs(time - originalTime) > TIME_TOLERANCE_SECONDS
    })
}

type Original = NonNullable<Awaited<ReturnType<typeof inspectSource>>>
function timingMatches(source: Original, frames: FrameReport) {
  if (!cappedRate(source.video)) return sameFrameTimes(source.originalFrames, frames)
  return Math.abs(frames.times.length - Number(source.video.duration) * outputFps) <= 1 + TIME_TOLERANCE_SECONDS &&
    frames.times.every((time, index) => Math.abs(time - frames.times[0] - index / outputFps) <= TIME_TOLERANCE_SECONDS)
}

function preservedSei(original: string[], candidate: string[] | null) {
  return candidate !== null && candidate.length === original.length + 1 && original.every(hash => candidate.includes(hash))
}

async function outputIssue(input: VideoSource, source: Original): Promise<SkipDetail | undefined> {
  const { before, video, originalSei, audioHash } = source
  const after = await probe(input.path, input.signal)
  if (!after || !sameOutput(before, after)) return 'OUTPUT_METADATA'
  const newFrames = await frameTimes(input, { ...video, codec_name: 'h264' })
  if (!newFrames || !timingMatches(source, newFrames)) return 'OUTPUT_TIMING'
  const newSei = await encoderSei(input)
  if (newFrames.sei !== originalSei.length + 1 || !preservedSei(originalSei, newSei)) return 'OUTPUT_SEI'
  if (audioHash !== null && await audioPacketHash(input.path, input.signal) !== audioHash) return 'OUTPUT_AUDIO'
  return undefined
}

async function assertUnchanged(path: string, source: BigIntStats): Promise<void> {
  const current = await lstat(path, { bigint: true })
  if (!current.isFile() || source.dev !== current.dev || source.ino !== current.ino ||
      source.size !== current.size || source.mtimeNs !== current.mtimeNs || source.ctimeNs !== current.ctimeNs) {
    throw new Error('video input changed during compression')
  }
}

// WHY: FFmpeg's near-limit -fs and per-allocation -max_alloc still require worker quotas.
const encodeAac = ['-c:a', 'aac', '-b:a', '192k', '-threads:a', '1']

async function encodeVideo({ path, signal }: VideoSource, { partial, size, original }: { partial: string; size: number; original: Original }): Promise<void> {
  const result = await run(['-nostdin', '-y', '-xerror', '-filter_threads', '1', '-filter_complex_threads', '1',
    '-noautorotate', ...inputArgs(path), '-map', '0', '-map_metadata', '0', '-map_chapters', '0',
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-threads:v', '2', '-udu_sei', original.video.codec_name === 'hevc' ? '0' : '1',
    ...(original.video.color_range === 'tv' ? ['-bsf:v', 'h264_metadata=video_full_range_flag=0'] : []),
    // WHY: FFmpeg 7 can decode trailing MP3/Opus padding beyond the declared audio duration.
    ...(original.audioDuration === null ? ['-c:a', 'copy'] : [...encodeAac, '-af', `atrim=duration=${original.audioDuration}`]),
    ...(cappedRate(original.video) ? ['-vf', fpsFilter] : []), '-fps_mode', 'passthrough', '-movflags', '+faststart', '-fs', String(size), '-f', 'mp4', partial],
  { program: 'ffmpeg', signal, timeoutMs: ENCODE_TIMEOUT_MS, maxOutputBytes: ENCODE_REPORT_BYTES })
  if (result.code !== 0 || result.overflow || result.reportedError) throw new Error('video encoder failed')
}

export async function compressVideo(input: string, { output, signal, onSkip }: CompressionEngineOptions): Promise<CompressionEngineResult> {
  aborted(signal)
  input = resolve(input); output = resolve(output)
  if (input === output) throw new Error('video input and output must differ')
  const source = await lstat(input, { bigint: true })
  if (!source.isFile() || source.size <= BigInt(0) || source.size > maxVideoBytes) return 'unsupported'
  return await compressRegularFile({ path: input, signal, onSkip }, { output, source })
}

async function compressRegularFile(input: VideoSource, { output, source }: { output: string; source: BigIntStats }): Promise<CompressionEngineResult> {
  const size = Number(source.size)
  const original = await inspectSource(input, size)
  if (!original) return 'unsupported'
  const work = await mkdtemp(join(dirname(output), '.video-compress-'))
  const partial = join(work, 'output.mp4')
  try {
    await encodeVideo(input, { partial, size, original })
    const outputStat = await stat(partial, { bigint: true })
    if (!acceptsOutputSize({ task: 'video.compress', input: source.size, output: outputStat.size })) return 'insufficient'
    const issue = await outputIssue({ path: partial, signal: input.signal }, original)
    if (issue) { input.onSkip?.(issue); return 'unsupported' }
    await assertUnchanged(input.path, source)
    return await publishVideo({ partial, output }, input.signal)
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function publishVideo({ partial, output }: { partial: string; output: string }, signal: AbortSignal) {
  aborted(signal)
  // WHY: A hard link publishes atomically without replacing an existing output.
  await link(partial, output)
  if (signal.aborted) {
    await unlink(output).catch(() => undefined)
    aborted(signal)
  }
  return 'encoded' as const
}
