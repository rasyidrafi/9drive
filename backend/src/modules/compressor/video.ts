import { maxVideoBytes, maxVideoFrames, savesEnough } from '../compression/policy.js'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { link, lstat, mkdtemp, rm, stat, unlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { inspectVideoContainer } from './video-container.js'

// Conservative initial profile. Do not relax these limits without measuring
// the worker's separate container CPU, memory, process and disk quotas.
const MAX_PIXELS = 3840 * 2160
const MAX_DURATION = 3600
const MAX_ALLOC = 64 * 1024 * 1024
const PROBE_BYTES = 1024 * 1024
const FRAME_REPORT_BYTES = 16 * 1024 * 1024
const PACKET_REPORT_BYTES = 32 * 1024 * 1024
const PROBE_TIMEOUT = 30_000
const SCAN_TIMEOUT = 30 * 60_000
const ENCODE_TIMEOUT = 2 * 60 * 60_000

type Result = 'encoded' | 'unsupported' | 'insufficient'
type RecordValue = Record<string, unknown>
interface Probe { streams?: RecordValue[]; format?: RecordValue; chapters?: RecordValue[] }


function aborted(signal: AbortSignal): void {
  if (signal.aborted) throw new Error('video compression aborted', { cause: signal.reason })
}

// No shell, no inherited stdin, no network protocols, and bounded reports.
// Wait for close even after SIGKILL so another job cannot overlap the child.
async function run(program: 'ffmpeg' | 'ffprobe', args: string[], signal: AbortSignal,
  timeout: number, maxOutput: number, consume?: (part: Buffer) => boolean): Promise<{
    code: number | null; output: string; overflow: boolean; refused: boolean; reportedError: boolean
  }> {
  aborted(signal)
  return new Promise((resolveRun, reject) => {
    const child = spawn(program, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    })
    let error: Error | undefined, overflow = false, refused = false, timedOut = false, length = 0, errorLength = 0
    const chunks: Buffer[] = []
    const kill = () => { try { child.kill('SIGKILL') } catch { /* already exited */ } }
    const onAbort = () => kill()
    const timer = setTimeout(() => { timedOut = true; kill() }, timeout)
    timer.unref()
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    child.on('error', e => { error = e })
    child.stdout.on('error', e => { error = e; kill() })
    child.stderr.on('error', e => { error = e; kill() })
    child.stderr.on('data', (part: Buffer) => {
      errorLength += part.length
      if (errorLength > 64 * 1024) { overflow = true; kill() }
    })
    child.stdout.on('data', (part: Buffer) => {
      length += part.length
      if (length > maxOutput) { overflow = true; kill() }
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
  })
}

const inputArgs = (path: string) => [
  '-v', 'error', '-max_alloc', String(MAX_ALLOC), '-protocol_whitelist', 'file,pipe',
  '-format_whitelist', 'mov', '-enable_drefs', '0', '-use_absolute_path', '0',
  '-max_streams', '8', '-max_probe_packets', '256', '-fpsprobesize', '0',
  '-codec_whitelist', 'h264,aac', '-threads', '2', '-max_pixels', String(MAX_PIXELS),
  '-f', 'mov', '-i', path,
]

async function probe(path: string, signal: AbortSignal): Promise<Probe | null> {
  const result = await run('ffprobe', [...inputArgs(path), '-show_format', '-show_streams', '-show_chapters', '-show_data_hash', 'sha256', '-of', 'json'],
    signal, PROBE_TIMEOUT, PROBE_BYTES)
  if (result.code !== 0 || result.overflow || result.reportedError) return null
  try { return JSON.parse(result.output) as Probe } catch { return null }
}

function record(value: unknown): RecordValue {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}
function seconds(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
function rate(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return null
  const [a, b] = value.split('/').map(Number)
  return b > 0 && Number.isFinite(a / b) ? a / b : null
}
function tagsEqual(a: unknown, b: unknown, ignored: string[]): boolean {
  const left = record(a), right = record(b)
  return Object.keys(left).every(key => ignored.includes(key) || (typeof left[key] === 'string' && left[key] === right[key]))
}
function closeTime(a: unknown, b: unknown): boolean {
  const x = seconds(a), y = seconds(b)
  return x !== null && y !== null && Math.abs(x - y) <= 0.001
}
function stableDisposition(a: unknown, b: unknown): boolean {
  const x = record(a), y = record(b)
  return Object.keys(x).every(key => x[key] === y[key]) && Object.keys(y).every(key => x[key] === y[key])
}

function eligible(p: Probe, container: { tags: Record<string, string>; tracks: number }): boolean {
  const format = record(p.format), streams = p.streams
  if (!Array.isArray(streams) || streams.length !== container.tracks || streams.length > 8 ||
      Number(format.nb_streams) !== streams.length || Number(format.nb_programs ?? 0) !== 0 ||
      (p.chapters?.length ?? 0) !== 0) return false
  const duration = seconds(format.duration), start = seconds(format.start_time)
  if (duration === null || duration <= 0 || duration > MAX_DURATION || start === null || start < 0) return false
  if (!tagsEqual(container.tags, format.tags, ['encoder'])) return false
  let videos = 0, audios = 0
  for (const stream of streams) {
    const side = stream.side_data_list
    if (side !== undefined && (!Array.isArray(side) || side.length !== 0)) return false
    const disposition = record(stream.disposition)
    if (Object.entries(disposition).some(([key, value]) => key !== 'default' && value !== 0)) return false
    if (seconds(stream.start_time) === null || seconds(stream.duration) === null || Number(stream.duration) <= 0) return false
    if (stream.codec_type === 'video') {
      videos++
      const width = Number(stream.width), height = Number(stream.height), fps = rate(stream.avg_frame_rate)
      if (stream.codec_name !== 'h264' || stream.pix_fmt !== 'yuv420p' ||
          !Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 ||
          width % 2 !== 0 || height % 2 !== 0 || width > 3840 || height > 2160 || width * height > MAX_PIXELS ||
          fps === null || fps <= 0 || fps > 60 ||
          (stream.field_order && !['progressive', 'unknown'].includes(String(stream.field_order))) ||
          (stream.color_transfer && !['unknown', 'bt709', 'smpte170m', 'bt470m', 'bt470bg', 'iec61966-2-1', 'iec61966-2-4', 'bt2020-10'].includes(String(stream.color_transfer))) ||
          (stream.color_primaries && !['unknown', 'bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'bt2020'].includes(String(stream.color_primaries)))) return false
    } else if (stream.codec_type === 'audio') {
      audios++
      const channels = Number(stream.channels), sampleRate = Number(stream.sample_rate)
      if (stream.codec_name !== 'aac' || !Number.isInteger(channels) || channels < 1 || channels > 6 ||
          !Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000) return false
    } else return false
  }
  return videos === 1 && audios <= 7
}

function sameOutput(input: Probe, output: Probe): boolean {
  const before = input.streams!, after = output.streams
  if (!after || before.length !== after.length || (output.chapters?.length ?? 0) !== 0 ||
      !closeTime(record(input.format).start_time, record(output.format).start_time) ||
      !closeTime(record(input.format).duration, record(output.format).duration) ||
      !tagsEqual(record(input.format).tags, record(output.format).tags, ['major_brand', 'minor_version', 'compatible_brands', 'encoder'])) return false
  for (let i = 0; i < before.length; i++) {
    const a = before[i], b = after[i]
    if (a.codec_type !== b.codec_type || !closeTime(a.start_time, b.start_time) || !closeTime(a.duration, b.duration) ||
        !stableDisposition(a.disposition, b.disposition) || !tagsEqual(a.tags, b.tags, ['encoder']) ||
        (Array.isArray(b.side_data_list) && b.side_data_list.length > 0)) return false
    const fields = a.codec_type === 'video'
      ? ['width', 'height', 'pix_fmt', 'sample_aspect_ratio', 'color_range', 'color_space', 'color_transfer', 'color_primaries', 'chroma_location']
      : ['codec_name', 'profile', 'channels', 'channel_layout', 'sample_rate', 'extradata_hash']
    if (a.codec_type === 'video' && b.codec_name !== 'h264') return false
    if (fields.some(field => (a[field] ?? 'unknown') !== (b[field] ?? 'unknown'))) return false
  }
  return true
}

// ffprobe does not expose every SEI payload as frame side data. Scan the
// length-prefixed AVC samples as an Annex B stream too, without buffering the
// video. Unknown NAL types can carry auxiliary pictures or other information.
async function hasSafeNals(path: string, size: number, signal: AbortSignal): Promise<boolean> {
  const startCode = Buffer.from([0, 0, 1])
  let tail = Buffer.alloc(0), count = 0
  const result = await run('ffmpeg', ['-nostdin', ...inputArgs(path), '-map', '0:v:0', '-c:v', 'copy',
    '-bsf:v', 'h264_mp4toannexb', '-f', 'h264', 'pipe:1'], signal, SCAN_TIMEOUT,
  Math.min(size * 2 + 1024 * 1024, Number(maxVideoBytes) * 2), part => {
    const data = Buffer.concat([tail, part])
    let from = 0, pos: number
    while ((pos = data.indexOf(startCode, from)) !== -1 && pos + 3 < data.length) {
      const nal = data[pos + 3] & 0x1f
      if (++count > 2_000_000 || ![1, 5, 6, 7, 8, 9, 12].includes(nal)) return false
      from = pos + 4
    }
    tail = Buffer.from(data.subarray(Math.max(0, data.length - 3)))
    return true
  })
  if (result.refused || result.overflow) return false
  if (result.code !== 0 || result.reportedError) throw new Error('video bitstream scan failed')
  return count > 0
}

// The overwhelmingly common x264 encoder-identification SEI is forwarded by
// libx264's udu_sei option. Parse and hash its actual payload, not just the
// generic ffprobe side-data label. All other SEI (captions, HDR, user-defined
// UUIDs, etc.) is skipped. A 1 MiB ceiling bounds even adversarial SEI output.
async function x264Sei(path: string, signal: AbortSignal): Promise<string[] | null> {
  const parts: Buffer[] = []
  const result = await run('ffmpeg', ['-nostdin', ...inputArgs(path), '-map', '0:v:0', '-c:v', 'copy',
    '-bsf:v', 'h264_mp4toannexb,filter_units=pass_types=6', '-f', 'h264', 'pipe:1'],
  signal, SCAN_TIMEOUT, 1024 * 1024, part => { parts.push(part); return true })
  if (result.overflow) return null
  if (result.code !== 0 || result.reportedError) throw new Error('video SEI scan failed')
  const data = Buffer.concat(parts), marker = Buffer.from([0, 0, 1]), hashes: string[] = []
  if (!data.length) return hashes
  let pos = data.indexOf(marker)
  if (pos < 0 || data.subarray(0, pos).some(byte => byte !== 0)) return null
  while (pos >= 0) {
    const start = pos + 3, next = data.indexOf(marker, start)
    let end = next < 0 ? data.length : next
    while (end > start && data[end - 1] === 0) end--
    if (start >= end || (data[start] & 0x1f) !== 6) return null
    const bytes: number[] = []
    let zeros = 0
    for (let i = start + 1; i < end; i++) {
      const byte = data[i]
      if (zeros >= 2 && byte === 3) {
        if (i + 1 >= end || data[i + 1] > 3) return null
        zeros = 0
        continue
      }
      bytes.push(byte)
      zeros = byte === 0 ? zeros + 1 : 0
    }
    const rbsp = Buffer.from(bytes)
    let at = 0
    while (at < rbsp.length && !(at === rbsp.length - 1 && rbsp[at] === 0x80)) {
      let type = 0, length = 0
      while (at < rbsp.length && rbsp[at] === 255) { type += 255; at++ }
      if (at >= rbsp.length) return null
      type += rbsp[at++]
      while (at < rbsp.length && rbsp[at] === 255) { length += 255; at++ }
      if (at >= rbsp.length) return null
      length += rbsp[at++]
      if (type !== 5 || length < 16 || at + length > rbsp.length) return null
      const payload = rbsp.subarray(at, at + length)
      if (payload.subarray(0, 16).toString('hex') !== 'dc45e9bde6d948b7962cd820d923eeef' ||
          !payload.subarray(16).toString('latin1').startsWith('x264 - core ')) return null
      hashes.push(createHash('sha256').update(payload).digest('hex'))
      at += length
    }
    if (at !== rbsp.length - 1 || rbsp[at] !== 0x80) return null
    pos = next
  }
  return hashes
}

// Decoding every frame detects changes that stream-level ffprobe cannot see:
// timestamps, interlacing, changing dimensions/pixel formats and frame side
// data (e.g. captions or dynamic HDR). Unregistered SEI is checked separately.
async function frameTimes(path: string, signal: AbortSignal, stream: RecordValue): Promise<{ times: number[]; sei: number[] } | null> {
  const result = await run('ffprobe', [...inputArgs(path), '-select_streams', 'v:0', '-show_frames',
    '-show_entries', 'frame=best_effort_timestamp_time,width,height,pix_fmt,interlaced_frame,repeat_pict,color_range,color_space,color_primaries,color_transfer:frame_side_data=side_data_type',
    '-of', 'compact=p=1'], signal, SCAN_TIMEOUT, FRAME_REPORT_BYTES)
  if (result.code !== 0 || result.overflow || result.reportedError) return null
  const times: number[] = [], sei: number[] = []
  for (const line of result.output.split('\n')) {
    if (!line) continue
    const parts = line.split('|')
    if (parts[0] !== 'frame') return null
    const values: Record<string, string> = Object.create(null)
    let seiCount = 0
    for (const part of parts.slice(1)) {
      const at = part.indexOf('=')
      if (at < 0) return null
      const key = part.slice(0, at), value = part.slice(at + 1)
      if (key.includes('side_data_type')) {
        if (value !== 'H.26[45] User Data Unregistered SEI message') return null
        seiCount++
      } else if (Object.hasOwn(values, key)) return null
      else values[key] = value
    }
    const time = seconds(values.best_effort_timestamp_time)
    const width = Number(values.width), height = Number(values.height)
    if (time === null || (times.length > 0 && time <= times[times.length - 1]) ||
        width !== stream.width || height !== stream.height || values.pix_fmt !== 'yuv420p' ||
        values.interlaced_frame !== '0' || values.repeat_pict !== '0' ||
        ['color_range', 'color_space', 'color_primaries', 'color_transfer'].some(key =>
          (values[key] ?? 'unknown') !== (stream[key] ?? 'unknown'))) return null
    times.push(time)
    sei.push(seiCount)
    if (times.length > maxVideoFrames) return null
  }
  return times.length ? { times, sei } : null
}

// AAC is copied rather than transcoded. Check packet bytes, timestamps and
// packet side data end-to-end, including encoder priming/skip-samples fields.
async function audioPacketHash(path: string, signal: AbortSignal): Promise<string | null> {
  const result = await run('ffprobe', [...inputArgs(path), '-select_streams', 'a', '-show_packets',
    '-show_data_hash', 'sha256', '-show_entries', 'packet=stream_index,pts_time,dts_time,duration_time,data_hash',
    '-of', 'compact=p=1'], signal, SCAN_TIMEOUT, PACKET_REPORT_BYTES)
  if (result.code !== 0 || result.overflow || result.reportedError || !result.output) return null
  for (const line of result.output.split('\n')) {
    if (line && (!line.startsWith('packet|') || !line.includes('|data_hash=SHA256:'))) return null
  }
  return createHash('sha256').update(result.output).digest('hex')
}

/**
 * Balanced H.264/MP4 encoding of a deliberately narrow, metadata-auditable
 * MP4 subset. AAC tracks are copied losslessly, never downmixed. Unknown or
 * unsupported content is skipped. The caller owns the input and the output
 * path; a private sibling directory and all partial output are always removed.
 * The worker deployment must additionally enforce hard cgroup/disk quotas:
 * FFmpeg's -fs is a near-limit and -max_alloc is a per-allocation limit.
 */
export async function compressVideo(input: string, output: string, signal: AbortSignal): Promise<Result> {
  aborted(signal)
  input = resolve(input); output = resolve(output)
  if (input === output) throw new Error('video input and output must differ')
  const source = await lstat(input, { bigint: true })
  if (!source.isFile() || source.size <= 0n || source.size > maxVideoBytes) return 'unsupported'
  const size = Number(source.size)
  const container = await inspectVideoContainer(input, size)
  aborted(signal)
  if (!container) return 'unsupported'
  const before = await probe(input, signal)
  if (!before || !eligible(before, container)) return 'unsupported'
  if (!await hasSafeNals(input, size, signal)) return 'unsupported'
  const originalSei = await x264Sei(input, signal)
  if (!originalSei || originalSei.length > 1) return 'unsupported'
  const video = before.streams!.find(stream => stream.codec_type === 'video')!
  const originalFrames = await frameTimes(input, signal, video)
  if (!originalFrames || originalFrames.sei[0] !== originalSei.length ||
      originalFrames.sei.slice(1).some(count => count !== 0)) return 'unsupported'
  const hasAudio = before.streams!.some(stream => stream.codec_type === 'audio')
  const audioHash = hasAudio ? await audioPacketHash(input, signal) : null
  if (hasAudio && !audioHash) return 'unsupported'
  const work = await mkdtemp(join(dirname(output), '.video-compress-'))
  const partial = join(work, 'output.mp4')
  let published = false
  try {
    // -fs stops runaway output near the source size; size, frame timestamps and
    // duration are all checked below, so a truncated result cannot be accepted.
    const result = await run('ffmpeg', ['-nostdin', '-y', '-xerror', '-filter_threads', '1', '-filter_complex_threads', '1',
      '-noautorotate', ...inputArgs(input), '-map', '0', '-map_metadata', '0', '-map_chapters', '0',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '23', '-threads:v', '2', '-udu_sei', '1',
      '-c:a', 'copy', '-fps_mode', 'passthrough', '-movflags', '+faststart', '-fs', String(size), '-f', 'mp4', partial],
    signal, ENCODE_TIMEOUT, 1024)
    if (result.code !== 0 || result.overflow || result.reportedError) throw new Error('video encoder failed')
    const outputStat = await stat(partial, { bigint: true })
    if (!savesEnough(source.size, outputStat.size)) return 'insufficient'
    const after = await probe(partial, signal)
    if (!after || !sameOutput(before, after)) return 'unsupported'
    const newFrames = await frameTimes(partial, signal, video)
    if (!newFrames || newFrames.times.length !== originalFrames.times.length ||
        newFrames.times.some((time, i) => Math.abs(time - originalFrames.times[i]) > 0.001) ||
        newFrames.sei[0] !== originalSei.length + 1 || newFrames.sei.slice(1).some(count => count !== 0)) return 'unsupported'
    const newSei = await x264Sei(partial, signal)
    if (!newSei || newSei.length !== originalSei.length + 1 ||
        originalSei.some(hash => !newSei.includes(hash))) return 'unsupported'
    if (hasAudio && await audioPacketHash(partial, signal) !== audioHash) return 'unsupported'
    const current = await lstat(input, { bigint: true })
    if (!current.isFile() || source.dev !== current.dev || source.ino !== current.ino ||
        source.size !== current.size || source.mtimeNs !== current.mtimeNs || source.ctimeNs !== current.ctimeNs) {
      throw new Error('video input changed during compression')
    }
    aborted(signal)
    // A hard link is an atomic no-replace publication on the same filesystem.
    await link(partial, output)
    published = true
    aborted(signal)
    return 'encoded'
  } catch (error) {
    if (published && signal.aborted) await unlink(output).catch(() => {})
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}
