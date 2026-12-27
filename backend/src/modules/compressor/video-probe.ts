import { createHash } from 'node:crypto'
import type { SkipDetail } from '../compression/skip.js'
import { audioCodecs, videoCodecs, averageRate, cappedRate, maxDurationSeconds, outputFps, videoFrameBudget } from '../compression/video-policy.js'

const MAX_WIDTH = 3840
const MAX_HEIGHT = 2160
export const MAX_PIXELS = MAX_WIDTH * MAX_HEIGHT
export const MAX_STREAMS = 8
const MAX_AUDIO_CHANNELS = 2
const cdRate = 44100, videoRate = 48000
const AUDIO_RATES = [cdRate, videoRate]
export const TIME_TOLERANCE_SECONDS = 0.001
const FRAME_COLOR_FIELDS = ['color_range', 'color_space', 'color_primaries', 'color_transfer']
const VIDEO_FIELDS = ['width', 'height', 'pix_fmt', 'sample_aspect_ratio', ...FRAME_COLOR_FIELDS]
const AUDIO_FIELDS = ['codec_name', 'profile', 'channels', 'channel_layout', 'sample_rate', 'extradata_hash']
const COLOR_TRANSFERS = ['unknown', 'bt709', 'smpte170m', 'bt470m', 'bt470bg', 'iec61966-2-1', 'iec61966-2-4', 'bt2020-10']
const COLOR_PRIMARIES = ['unknown', 'bt709', 'bt470m', 'bt470bg', 'smpte170m', 'smpte240m', 'bt2020']

export type RecordValue = Record<string, unknown>
export type Probe = { streams?: RecordValue[]; format?: RecordValue; chapters?: RecordValue[] }
export type FrameReport = { times: number[]; sei: number }

function record(value: unknown): RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : {}
}

function seconds(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : null
}

function tagsEqual({ before, after }: { before: unknown; after: unknown }, ignored = ['encoder']): boolean {
  const right = record(after)
  return Object.entries(record(before)).every(([key, value]) => ignored.includes(key) ||
    (typeof value === 'string' && value === Reflect.get(right, key)))
}

function closeTime(before: unknown, after: unknown): boolean {
  const left = seconds(before), right = seconds(after)
  return left !== null && right !== null && Math.abs(left - right) <= TIME_TOLERANCE_SECONDS
}

function sameDuration({ before, after }: { before: RecordValue; after: RecordValue }, capped: boolean): boolean {
  return capped ? Math.abs(Number(before.duration) - Number(after.duration)) <= 1 / outputFps + TIME_TOLERANCE_SECONDS
    : closeTime(before.duration, after.duration)
}

function stableDisposition(before: unknown, after: unknown): boolean {
  const left = record(before), right = record(after)
  return Object.entries(left).every(([key, value]) => value === Reflect.get(right, key)) &&
    Object.entries(right).every(([key, value]) => value === Reflect.get(left, key))
}

function integerInRange(value: number, { min, max }: { min: number; max: number }): boolean {
  return Number.isInteger(value) && value >= min && value <= max
}

function evenDimension(value: number, max: number): boolean {
  return integerInRange(value, { min: 2, max }) && value % 2 === 0
}

function optionalLabel(value: unknown, allowed: string[]): boolean {
  // WHY: ffprobe can omit a label; retain the existing coercion for present labels.
  return !Boolean(value) || allowed.includes(String(value))
}

function videoIssue(stream: RecordValue): SkipDetail | undefined {
  const width = Number(stream.width), height = Number(stream.height), fps = averageRate(stream.avg_frame_rate)
  if (!videoCodecs.has(String(stream.codec_name))) return 'VIDEO_CODEC'
  if (!eligibleDimensions(width, height)) return 'VIDEO_GEOMETRY'
  if (fps <= 0) return 'VIDEO_RATE'
  if (Number(stream.nb_frames) > videoFrameBudget(width, height)) return 'VIDEO_BUDGET'
  if (stream.pix_fmt !== 'yuv420p' || !optionalLabel(stream.field_order, ['progressive', 'unknown']) ||
      !optionalLabel(stream.color_transfer, COLOR_TRANSFERS) || !optionalLabel(stream.color_primaries, COLOR_PRIMARIES)) return 'VIDEO_COLOR'
  return undefined
}

function eligibleDimensions(width: number, height: number): boolean {
  return evenDimension(Math.max(width, height), MAX_WIDTH) && evenDimension(Math.min(width, height), MAX_HEIGHT) && width * height <= MAX_PIXELS
}

function eligibleAudio(stream: RecordValue): boolean {
  const channels = Number(stream.channels), sampleRate = Number(stream.sample_rate)
  return audioCodecs.has(String(stream.codec_name)) && integerInRange(channels, { min: 1, max: MAX_AUDIO_CHANNELS }) &&
    AUDIO_RATES.includes(sampleRate)
}

function hasStreamTiming(stream: RecordValue) {
  return seconds(stream.start_time) !== null && seconds(stream.duration) !== null && Number(stream.duration) > 0
}

function streamIssue(stream: RecordValue): SkipDetail | undefined {
  const side = stream.side_data_list
  if (side !== undefined && (!Array.isArray(side) || side.length !== 0)) return 'VIDEO_METADATA'
  if (Object.entries(record(stream.disposition)).some(([key, value]) => key !== 'default' && value !== 0)) return 'VIDEO_METADATA'
  if (!hasStreamTiming(stream)) return 'VIDEO_METADATA'
  if (stream.codec_type === 'video') return videoIssue(stream)
  if (stream.codec_type !== 'audio') return 'VIDEO_TRACKS'
  return eligibleAudio(stream) ? undefined : 'VIDEO_AUDIO'
}

function eligibleFormat(format: RecordValue): boolean {
  const duration = seconds(format.duration), start = seconds(format.start_time)
  return duration !== null && duration > 0 && duration <= maxDurationSeconds && start !== null && start >= 0
}

export function probeIssue(probe: Probe, container: { tags: Record<string, string>; tracks: number }): SkipDetail | undefined {
  const format = record(probe.format), streams = probe.streams
  if (!Array.isArray(streams) || streams.length !== container.tracks || streams.length > MAX_STREAMS) return 'VIDEO_TRACKS'
  if (!hasExpectedLayout(probe, { format, streamCount: streams.length })) return 'VIDEO_TRACKS'
  if (!eligibleFormat(format)) return 'VIDEO_DURATION'
  if (!tagsEqual({ before: container.tags, after: format.tags })) return 'VIDEO_METADATA'
  if (streams.filter(stream => stream.codec_type === 'video').length !== 1) return 'VIDEO_TRACKS'
  if (streams.length > 2 && streams.some(stream => stream.codec_type === 'audio' && stream.codec_name !== 'aac')) return 'VIDEO_AUDIO'
  return streams.map(streamIssue).find(issue => issue !== undefined)
}

function hasExpectedLayout(probe: Probe, { format, streamCount }: { format: RecordValue; streamCount: number }): boolean {
  return Number(format.nb_streams) === streamCount && Number(format.nb_programs ?? 0) === 0 && (probe.chapters?.length ?? 0) === 0
}

function sameFields({ before, after }: { before: RecordValue; after: RecordValue }, fields: string[]): boolean {
  return fields.every(field => (Reflect.get(before, field) ?? 'unknown') === (Reflect.get(after, field) ?? 'unknown'))
}

function sameStream(before: RecordValue, after: RecordValue): boolean {
  if (before.codec_type !== after.codec_type || !closeTime(before.start_time, after.start_time) || !sameDuration({ before, after }, cappedRate(before)) ||
      !stableDisposition(before.disposition, after.disposition) || !tagsEqual({ before: before.tags, after: after.tags }) ||
      (Array.isArray(after.side_data_list) && after.side_data_list.length > 0)) return false
  if (before.codec_type === 'video') return sameVideoStream(before, after)
  return sameAudioStream(before, after)
}

function sameAudioStream(before: RecordValue, after: RecordValue) {
  if (after.codec_name !== 'aac') return false
  const fields = before.codec_name === 'aac' ? AUDIO_FIELDS : ['channels', 'sample_rate', 'channel_layout']
  return sameFields({ before, after }, fields)
}

function sameVideoStream(before: RecordValue, after: RecordValue) {
  const chroma = before.chroma_location
  if (chroma !== undefined && chroma !== 'unspecified' && chroma !== after.chroma_location) return false
  return after.codec_name === 'h264' && !cappedRate(after) && sameFields({ before, after }, VIDEO_FIELDS)
}

function sameFormat({ before, after }: { before: RecordValue; after: RecordValue }, capped: boolean): boolean {
  return closeTime(before.start_time, after.start_time) && sameDuration({ before, after }, capped) &&
    tagsEqual({ before: before.tags, after: after.tags }, ['major_brand', 'minor_version', 'compatible_brands', 'encoder'])
}

export function sameOutput(input: Probe, output: Probe): boolean {
  const before = input.streams, after = output.streams
  if (!before || !after || before.length !== after.length || (output.chapters?.length ?? 0) !== 0 ||
      !sameFormat({ before: record(input.format), after: record(output.format) }, before.some(stream => stream.codec_type === 'video' && cappedRate(stream)))) return false
  return before.every((stream, index) => {
    const candidate = after.at(index)
    return candidate !== undefined && sameStream(stream, candidate)
  })
}

function parseFrame(line: string): { values: RecordValue; seiCount: number } | null {
  const parts = line.split('|')
  if (parts[0] !== 'frame') return null
  const values = Object.create(null) as RecordValue
  let seiCount = 0
  for (const part of parts.slice(1)) {
    const at = part.indexOf('=')
    if (at < 0) return null
    const key = part.slice(0, at), value = part.slice(at + 1)
    if (key.includes('side_data_type')) {
      if (value !== 'H.26[45] User Data Unregistered SEI message') return null
      seiCount++
    } else {
      if (Object.hasOwn(values, key)) return null
      Reflect.set(values, key, value)
    }
  }
  return { values, seiCount }
}

function matchesFrame(values: RecordValue, stream: RecordValue): boolean {
  return Number(values.width) === stream.width && Number(values.height) === stream.height &&
    values.pix_fmt === 'yuv420p' && values.interlaced_frame === '0' && values.repeat_pict === '0' &&
    sameFields({ before: values, after: stream }, FRAME_COLOR_FIELDS)
}

export function frameReader(stream: RecordValue) {
  const maxFrames = videoFrameBudget(Number(stream.width), Number(stream.height))
  const report: FrameReport = { times: [], sei: 0 }
  const repeatedSei = () => stream.codec_name === 'hevc' ? report.sei : 0
  function accept(line: string): boolean {
    const frame = parseFrame(line)
    if (!frame || !matchesFrame(frame.values, stream)) return false
    const time = seconds(frame.values.best_effort_timestamp_time), previous = report.times.at(-1)
    if (time === null || (previous !== undefined && time <= previous)) return false
    // WHY: HEVC decoders repeat a single stream-level encoder identifier on decoded frames.
    if (previous === undefined) report.sei = frame.seiCount
    else if (frame.seiCount !== 0 && frame.seiCount !== repeatedSei()) return false
    report.times.push(time)
    return report.times.length <= maxFrames
  }
  return { report, accept }
}

export const ANNEX_B_START = Buffer.from([0, 0, 1])
export const NAL_TYPE_MASK = 0x1f
export const SEI_NAL_TYPE = 6
const EMULATION_PREVENTION_BYTE = 3
const SEI_TRAILING_BITS = 0x80
const SEI_FIELD_CONTINUATION = 255
const SEI_UNREGISTERED_USER_DATA = 5
const SEI_UUID_BYTES = 16
const HEVC_PREFIX_SEI = 78
const X264_SEI_UUID = 'dc45e9bde6d948b7962cd820d923eeef'

export function parseEncoderSei(data: Buffer, hevc = false): string[] | null {
  const hashes: string[] = []
  if (!data.length) return hashes
  let pos = data.indexOf(ANNEX_B_START)
  if (pos < 0 || data.subarray(0, pos).some(byte => byte !== 0)) return null
  while (pos >= 0) {
    const start = pos + ANNEX_B_START.length, next = data.indexOf(ANNEX_B_START, start)
    if (!hashSeiNal(data.subarray(start, next < 0 ? data.length : next), { hashes, hevc })) return null
    pos = next
  }
  return hashes
}

function hashSeiNal(nal: Buffer, { hashes, hevc }: { hashes: string[]; hevc: boolean }): boolean {
  let end = nal.length
  while (end > 0 && nal.readUInt8(end - 1) === 0) end--
  if (end === 0) return false
  if (hevc ? nal.readUInt8(0) !== HEVC_PREFIX_SEI : (nal.readUInt8(0) & NAL_TYPE_MASK) !== SEI_NAL_TYPE) return false
  const rbsp = unescapeSei(nal.subarray(hevc ? 2 : 1, end))
  return rbsp !== null && hashSeiPayloads(rbsp, hashes)
}

function unescapeSei(data: Buffer): Buffer | null {
  const bytes: number[] = []
  let zeros = 0
  for (const [index, byte] of data.entries()) {
    if (zeros >= 2 && byte === EMULATION_PREVENTION_BYTE) {
      if (index + 1 >= data.length || data.readUInt8(index + 1) > EMULATION_PREVENTION_BYTE) return null
      zeros = 0
      continue
    }
    bytes.push(byte)
    zeros = byte === 0 ? zeros + 1 : 0
  }
  return Buffer.from(bytes)
}

function readSeiField(rbsp: Buffer, start: number): { value: number; end: number } | null {
  let end = start, value = 0
  while (end < rbsp.length && rbsp.readUInt8(end) === SEI_FIELD_CONTINUATION) {
    value += SEI_FIELD_CONTINUATION
    end++
  }
  return end < rbsp.length ? { value: value + rbsp.readUInt8(end), end: end + 1 } : null
}

function isEncoderPayload(payload: Buffer): boolean {
  if (payload.subarray(0, SEI_UUID_BYTES).toString('hex') === '2ca2de09b51747dbbb55a4fe7fc2fc4e') {
    return payload.subarray(SEI_UUID_BYTES).toString('latin1').startsWith('x265 (build ')
  }
  return payload.subarray(0, SEI_UUID_BYTES).toString('hex') === X264_SEI_UUID &&
    payload.subarray(SEI_UUID_BYTES).toString('latin1').startsWith('x264 - core ')
}

function hashSeiPayloads(rbsp: Buffer, hashes: string[]): boolean {
  let at = 0
  while (at < rbsp.length) {
    if (at === rbsp.length - 1 && rbsp.readUInt8(at) === SEI_TRAILING_BITS) return true
    const type = readSeiField(rbsp, at)
    if (type?.value !== SEI_UNREGISTERED_USER_DATA) return false
    const length = readSeiField(rbsp, type.end)
    if (!length || length.value < SEI_UUID_BYTES || length.end + length.value > rbsp.length) return false
    at = length.end + length.value
    const payload = rbsp.subarray(length.end, at)
    if (!isEncoderPayload(payload)) return false
    hashes.push(createHash('sha256').update(payload).digest('hex'))
  }
  return false
}
