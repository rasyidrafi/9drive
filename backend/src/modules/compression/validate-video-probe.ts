import { maxVideoFrames } from './policy.js'
import { unsafe } from './validate-io.js'
import {
  MAX_PROBE_BYTES,
  MAX_VIDEO_PIXELS,
  RESTRICTED_MOV_INPUT_ARGS,
  runProcess,
} from './validate-video-process.js'
import type { MovieFacts } from './validate-mp4.js'
import type { Asset } from './validate.js'

const MIN_MOV_STREAMS = 1
const MAX_MOV_STREAMS = 2
const MAX_AUDIO_PACKETS_PER_FRAME = 4
const TIMING_TOLERANCE_SECONDS = 0.001
const SAMPLE_RATE_CD = 44100
const SAMPLE_RATE_VIDEO = 48000
const VIDEO_CODEC = 'h264'
const VIDEO_PIXEL_FORMAT = 'yuv420p'
const AUDIO_CODEC = 'aac'
const FIELD_ORDER_PROGRESSIVE = 'progressive'
const FIELD_ORDER_UNKNOWN = 'unknown'
const MAX_BITS_PER_RAW_SAMPLE = '8'
const SEI_USER_DATA_TYPE = 'H.26[45] User Data Unregistered SEI message'
const ALLOWED_COLOR_VALUES = new Set(['unknown', 'unspecified', 'tv', 'bt709'])
const SHA256_HASH_PATTERN = /^SHA256:[0-9a-f]{64}$/
const PROBE_ENTRIES = 'stream=index,codec_name,codec_type,profile,width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries,field_order,nb_frames,time_base,start_time,duration,sample_rate,channels,channel_layout,extradata_hash,bits_per_raw_sample,sample_aspect_ratio:stream_tags:stream_disposition:stream_side_data:format=duration,start_time:format_tags:chapter:frame=media_type,stream_index,best_effort_timestamp_time,duration_time,nb_samples,width,height,pix_fmt:frame_side_data:packet=stream_index,pts_time,duration_time,data_hash:packet_side_data'

export type Item = Record<string, unknown>
export type Probe = { video: Item; audio?: Item; frames: Item[]; packets: Item[]; format: Item; hash: string }
type ProbeOptions = { asset: Asset; structure: MovieFacts; signal: AbortSignal }
type ProbeData = { format: Item; streams: Item[]; probeItems: Item[] }
type ProbeTracks = { video: Item; audio: Item | undefined }
type ProbeItems = { frames: Item[]; packets: Item[] }

function isRecord(value: unknown): value is Item {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function record(value: unknown): Item {
  if (!isRecord(value)) unsafe()
  return value
}

export function sideData(item: Item): Item[] {
  if (item.side_data_list === undefined || item.side_data_list === null) return []
  if (!Array.isArray(item.side_data_list)) unsafe()
  return item.side_data_list.map(record)
}

export function numeric(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') unsafe()
  const result = Number(value)
  if (!Number.isFinite(result)) unsafe()
  return result
}

export function near(source: unknown, target: unknown): boolean {
  return Math.abs(numeric(source) - numeric(target)) <= TIMING_TOLERANCE_SECONDS
}

function parseProbeData(stdout: string): Item {
  try {
    return record(JSON.parse(stdout))
  } catch {
    return unsafe()
  }
}

function readProbeData(data: Item, structure: MovieFacts): ProbeData {
  const rawStreams = data.streams
  const chapters = data.chapters
  const rawPackets = data.packets_and_frames
  if (!Array.isArray(rawStreams) || rawStreams.length < MIN_MOV_STREAMS || rawStreams.length > MAX_MOV_STREAMS ||
      rawStreams.length !== structure.tracks || !Array.isArray(chapters) || chapters.length !== 0 ||
      !Array.isArray(rawPackets)) unsafe()
  const format = record(data.format)
  return { format, streams: rawStreams.map(record), probeItems: rawPackets.map(record) }
}

function validateFormatTags(format: Item, structure: MovieFacts): void {
  const formatTags = new Map(Object.entries(format.tags == null ? {} : record(format.tags)))
  for (const [key, value] of Object.entries(structure.tags)) {
    if (key !== 'encoder' && formatTags.get(key) !== value) unsafe()
  }
}

function readProbeTracks(streams: Item[]): ProbeTracks {
  const videos = streams.filter(item => item.codec_type === 'video')
  const audios = streams.filter(item => item.codec_type === 'audio')
  if (videos.length !== 1 || audios.length > 1 || videos.length + audios.length !== streams.length) unsafe()
  return { video: videos.at(0) ?? unsafe(), audio: audios.at(0) }
}

function readProbeItems(options: { probeItems: Item[]; video: Item; audio: Item | undefined }): ProbeItems {
  const frames = options.probeItems.filter(item => item.type === 'frame' && item.stream_index === options.video.index)
  const audio = options.audio
  const packets = audio !== undefined
    ? options.probeItems.filter(item => item.type === 'packet' && item.stream_index === audio.index)
    : []
  return { frames, packets }
}

function hasAllowedColorValue(value: unknown): boolean {
  if (typeof value === 'string') return value === '' || ALLOWED_COLOR_VALUES.has(value)
  return value === undefined || value === null || value === false || value === 0
}

function validateVideoCodec(video: Item): void {
  if (video.codec_name !== VIDEO_CODEC || video.pix_fmt !== VIDEO_PIXEL_FORMAT) unsafe()
}

function validateVideoGeometry(video: Item): void {
  const { width, height } = video
  if (typeof width !== 'number' || typeof height !== 'number' ||
      !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) unsafe()
  if (width * height > MAX_VIDEO_PIXELS) unsafe()
}

function validateVideoFieldOrder(video: Item): void {
  if (video.field_order !== undefined && video.field_order !== FIELD_ORDER_PROGRESSIVE &&
      video.field_order !== FIELD_ORDER_UNKNOWN) unsafe()
}

function validateVideoSampleFormat(video: Item): void {
  if (Boolean(video.bits_per_raw_sample) && video.bits_per_raw_sample !== MAX_BITS_PER_RAW_SAMPLE) unsafe()
  if (Boolean(video.sample_aspect_ratio) && video.sample_aspect_ratio !== '1:1') unsafe()
  if (sideData(video).length > 0) unsafe()
}

function validateVideoColorMetadata(video: Item): void {
  if (!hasAllowedColorValue(video.color_range) || !hasAllowedColorValue(video.color_space) ||
      !hasAllowedColorValue(video.color_transfer) || !hasAllowedColorValue(video.color_primaries)) unsafe()
}

function validateVideoStream(video: Item): void {
  validateVideoCodec(video)
  validateVideoGeometry(video)
  validateVideoFieldOrder(video)
  validateVideoSampleFormat(video)
  validateVideoColorMetadata(video)
}

function validateAudioStream(audio: Item): void {
  if (audio.codec_name !== AUDIO_CODEC || (audio.channels !== 1 && audio.channels !== 2) ||
      sideData(audio).length > 0) unsafe()
  const sampleRate = numeric(audio.sample_rate)
  if (sampleRate !== SAMPLE_RATE_CD && sampleRate !== SAMPLE_RATE_VIDEO) unsafe()
}

function validateProbeCounts(options: { frames: Item[]; audio: Item | undefined; packets: Item[] }): void {
  if (options.frames.length === 0 || options.frames.length > maxVideoFrames) unsafe()
  if (options.audio !== undefined && (options.packets.length === 0 ||
      options.packets.length > maxVideoFrames * MAX_AUDIO_PACKETS_PER_FRAME)) unsafe()
}

function validateFrame(frame: Item, options: { video: Item; isFirst: boolean }): void {
  if (frame.media_type !== 'video' || frame.width !== options.video.width ||
      frame.height !== options.video.height || frame.pix_fmt !== options.video.pix_fmt) unsafe()
  numeric(frame.best_effort_timestamp_time)
  numeric(frame.duration_time)
  if (sideData(frame).some(side => !options.isFirst || side.side_data_type !== SEI_USER_DATA_TYPE)) unsafe()
}

function validateFrames(frames: Item[], video: Item): void {
  for (const [index, frame] of frames.entries()) validateFrame(frame, { video, isFirst: index === 0 })
}

function validatePacket(packet: Item): void {
  if (typeof packet.data_hash !== 'string' || !SHA256_HASH_PATTERN.test(packet.data_hash)) unsafe()
  numeric(packet.pts_time)
  numeric(packet.duration_time)
}

function validatePackets(packets: Item[]): void {
  for (const packet of packets) validatePacket(packet)
}

export async function probeVideo(options: ProbeOptions): Promise<Probe> {
  const result = await runProcess({
    program: 'ffprobe',
    args: [
      '-hide_banner', '-v', 'error', '-max_alloc', '67108864', ...RESTRICTED_MOV_INPUT_ARGS,
      '-show_streams', '-show_format', '-show_chapters', '-show_packets', '-show_frames', '-show_data_hash', 'sha256',
      '-show_entries', PROBE_ENTRIES, '-of', 'json', '-i', 'pipe:0',
    ],
    assets: [options.asset],
    signal: options.signal,
    outputLimit: MAX_PROBE_BYTES,
  })
  if (result.stderr.trim()) unsafe()
  const data = parseProbeData(result.stdout)
  const { format, streams, probeItems } = readProbeData(data, options.structure)
  validateFormatTags(format, options.structure)
  const { video, audio } = readProbeTracks(streams)
  validateVideoStream(video)
  if (audio !== undefined) validateAudioStream(audio)
  const { frames, packets } = readProbeItems({ probeItems, video, audio })
  validateProbeCounts({ frames, audio, packets })
  validateFrames(frames, video)
  validatePackets(packets)
  return { video, audio, frames, packets, format, hash: result.hashes[0] }
}
