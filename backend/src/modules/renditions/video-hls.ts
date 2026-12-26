import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { mediaConfig } from '../../config/media.js'
import {
  aborted, BITS_PER_BYTE, durationMatches, ENCODE_TIMEOUT_MS, isAacLc, MAX_REPORT_BYTES,
  nonempty, number, probe, runVideoTool, type Source, streamMaps, videoInputOptions,
} from './video-source.js'

const LADDER = {
  low: { height: 360, bitrate: 600_000 },
  sd: { height: 480, bitrate: 1_200_000 },
  hd: { height: 720, bitrate: 2_500_000 },
  fullHd: { height: 1080, bitrate: 5_000_000 },
}
const MIN_BITRATE = 100_000
const SEGMENT_SECONDS = 4
const MAXRATE_FACTOR = 1.2
const DURATION_PADDING_SECONDS = 0.5
const DURATION_DECIMALS = 3
const PEAK_HEADROOM = 1.1
const ALIGNMENT_FRAME_TOLERANCE = 1.1
const MIN_ALIGNMENT_TOLERANCE_SECONDS = 0.1
const PRIVATE_DIR = 0o700
const PRIVATE_FILE = 0o600
const PLAYLIST = 'playlist.m3u8'
const MASTER = 'master.m3u8'
const INIT = 'init.mp4'
const INIT_TAG = '#EXT-X-MAP:URI="init.mp4"'
const DURATION_TAG = '#EXTINF:'
const INVALID_DURATION = 'invalid HLS duration'

type Variant = { height: number; width: number; actualHeight: number; durations: number[]; bandwidth: number; average: number; codecs?: string }
type VariantTarget = { input: string; dir: string; height: number; source: Source; signal: AbortSignal }

export function configuredTiers(): number[] {
  const setting = mediaConfig.tiers?.trim()
  if (setting === undefined || setting === '') return [LADDER.sd.height, LADDER.hd.height]
  const parts = setting.split(',').map(part => part.trim())
  if (parts.some(part => !/^(360|480|720|1080)$/.test(part))) throw new Error('invalid RENDITION_TIERS')
  return [...new Set(parts.map(Number))].sort((left, right) => left - right)
}

function tiers(height: number): number[] {
  const configured = configuredTiers().filter(tier => tier <= height)
  // WHY: A small source still gets one usable rendition without upscaling.
  return configured.length ? configured : [Math.floor(height / 2) * 2]
}

function encodingOptions({ height, source }: VariantTarget, gpu: boolean): string[] {
  const tier = Object.values(LADDER).find(candidate => candidate.height === height)
  const bitrate = tier?.bitrate ?? Math.max(MIN_BITRATE, Math.round(LADDER.low.bitrate * height / LADDER.low.height))
  const scale = `scale=w='max(2,trunc(iw*min(1,${height}/ih)/2)*2)':h='max(2,trunc(ih*min(1,${height}/ih)/2)*2)'`
  return ['-vf', scale, '-pix_fmt', 'yuv420p',
    '-c:v', gpu ? 'h264_nvenc' : 'libx264', '-preset', gpu ? 'p4' : 'veryfast', '-threads:v', '2',
    '-profile:v', 'high', '-b:v', String(bitrate), '-maxrate', String(Math.ceil(bitrate * MAXRATE_FACTOR)), '-bufsize', String(bitrate * 2),
    '-g', String(Math.ceil(source.fps * SEGMENT_SECONDS)), '-sc_threshold', '0', '-flags', '+cgop',
    '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`, ...(gpu ? ['-forced-idr', '1'] : ['-x264-params', 'open-gop=0:scenecut=0']),
    ...(source.audio ? ['-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000', '-threads:a', '1'] : ['-an'])]
}

async function encodeVariant(target: VariantTarget, gpu: boolean): Promise<boolean> {
  const { input, dir, source, signal } = target
  await mkdir(dir, { recursive: true, mode: PRIVATE_DIR })
  const args = ['-nostdin', '-y', '-v', 'error', '-filter_threads', '1', '-filter_complex_threads', '1',
    ...videoInputOptions(input), ...streamMaps(source), '-map_metadata', '-1', '-map_chapters', '-1', ...encodingOptions(target, gpu),
    '-fps_mode', 'passthrough', '-t', (source.duration + DURATION_PADDING_SECONDS).toFixed(DURATION_DECIMALS), '-f', 'hls',
    '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
    '-hls_fmp4_init_filename', INIT, '-hls_flags', 'independent_segments', '-start_number', '1',
    '-hls_segment_filename', join(dir, 'segment-%04d.m4s'), join(dir, PLAYLIST)]
  return (await runVideoTool('ffmpeg', { args, signal, timeout: ENCODE_TIMEOUT_MS })).code === 0
}

function readDuration(line: string, pending: number | undefined): number {
  if (pending !== undefined) throw new Error(INVALID_DURATION)
  const duration = number(line.slice(DURATION_TAG.length).split(',')[0])
  if (!Number.isFinite(duration) || duration <= 0) throw new Error(INVALID_DURATION)
  return duration
}

function isMediaLine(line: string): boolean {
  return line !== '' && !line.startsWith('#')
}

async function checkResources(dir: string, segments: Set<string>): Promise<void> {
  if (segments.size === 0 || (await readdir(dir)).some(name =>
    name !== PLAYLIST && name !== INIT && !segments.has(name))) throw new Error('invalid HLS resources')
}

async function measureSegments(text: string, { dir, initSize }: { dir: string; initSize: number }) {
  const segments = new Set<string>()
  const durations: number[] = []
  let pending: number | undefined, peak = 0, bytes = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith(DURATION_TAG)) {
      pending = readDuration(line, pending)
    } else if (isMediaLine(line)) {
      if (pending === undefined || !/^segment-\d{4,}\.m4s$/.test(line) || segments.has(line)) throw new Error('invalid HLS segment')
      const size = await nonempty(join(dir, line))
      durations.push(pending)
      segments.add(line)
      bytes += size
      peak = Math.max(peak, (size + initSize) * BITS_PER_BYTE / pending)
      pending = undefined
    } else if (line.includes('URI=') && line !== INIT_TAG) throw new Error('unexpected HLS resource')
  }
  if (pending !== undefined) throw new Error('invalid HLS resources')
  await checkResources(dir, segments)
  return { durations, peak, bytes }
}

async function playlistStats(dir: string, expectedDuration: number) {
  const path = join(dir, PLAYLIST)
  if (await nonempty(path) > MAX_REPORT_BYTES) throw new Error('invalid HLS playlist')
  const text = await readFile(path, 'utf8')
  if (!text.startsWith('#EXTM3U\n') || !text.includes('#EXT-X-ENDLIST') || !text.includes(INIT_TAG)) {
    throw new Error('invalid HLS playlist')
  }
  const initSize = await nonempty(join(dir, INIT))
  const { durations, peak, bytes } = await measureSegments(text, { dir, initSize })
  const total = durations.reduce((sum, duration) => sum + duration, 0)
  if (!durationMatches(total, expectedDuration)) throw new Error(INVALID_DURATION)
  return { durations, bandwidth: Math.ceil(peak * PEAK_HEADROOM), average: Math.ceil((bytes + initSize) * BITS_PER_BYTE / total) }
}

function avcCodec(video: Source['video']): string | undefined {
  // WHY: AVCDecoderConfigurationRecord starts with 01, profile, compatibility and level. Use actual output levels.
  const dump = typeof video.extradata === 'string' ? video.extradata : ''
  const avc = /(?:^|\n)00000000:\s*01([0-9a-f]{2})\s+([0-9a-f]{4})/i.exec(dump)
  return avc && video.codec_tag_string === 'avc1' ? `avc1.${(avc[1] + avc[2]).toLowerCase()}` : undefined
}

function fitsDimension(value: number, max: number): boolean {
  return Number.isInteger(value) && value >= 2 && value <= max
}

function matchesVariantAudio(audio: Source['audio'], sourceAudio: Source['audio']): boolean {
  return audio === undefined ? sourceAudio === undefined : sourceAudio !== undefined && isAacLc(audio)
}

async function variantTracks({ dir, height, source, signal }: VariantTarget) {
  const { streams } = await probe({ input: join(dir, PLAYLIST), signal, hls: true })
  const video = streams.find(track => track.codec_type === 'video'), audio = streams.find(track => track.codec_type === 'audio')
  if (video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p') throw new Error('invalid HLS tracks')
  const width = number(video.width), actualHeight = number(video.height)
  const validDimensions = fitsDimension(width, source.width) && fitsDimension(actualHeight, Math.min(source.height, height))
  if (!validDimensions || !matchesVariantAudio(audio, source.audio)) throw new Error('invalid HLS tracks')
  const avc = avcCodec(video)
  const codecs = avc !== undefined && audio ? `${avc},mp4a.40.2` : avc
  return { width, actualHeight, codecs }
}

async function validateVariant(target: VariantTarget): Promise<Variant> {
  const playlist = await playlistStats(target.dir, target.source.duration)
  return { height: target.height, ...playlist, ...await variantTracks(target) }
}

async function gpuVariant(target: VariantTarget): Promise<Variant | undefined> {
  if (await encodeVariant(target, true)) {
    try { return await validateVariant(target) } catch (error) {
      if (target.signal.aborted) throw error
    }
  }
  // WHY: Missing device/driver/encoder or invalid output can be normal. Never reuse partial files.
  await rm(target.dir, { recursive: true, force: true })
  return undefined
}

function checkAlignment(variants: Variant[], fps: number): void {
  // WHY: Forced keyframes must land at the same frame in every rendition.
  const reference = variants[0].durations
  const tolerance = Math.max(MIN_ALIGNMENT_TOLERANCE_SECONDS, ALIGNMENT_FRAME_TOLERANCE / fps)
  for (const variant of variants.slice(1)) {
    if (variant.durations.length !== reference.length) throw new Error('unaligned HLS variants')
    let referenceTime = 0, variantTime = 0
    for (const [index, duration] of reference.entries()) {
      const variantDuration = variant.durations.at(index)
      if (variantDuration === undefined) throw new Error('unaligned HLS variants')
      referenceTime += duration
      variantTime += variantDuration
      if (Math.abs(referenceTime - variantTime) > tolerance) throw new Error('unaligned HLS variants')
    }
  }
}

async function writeMaster(dir: string, variants: Variant[]): Promise<void> {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS']
  for (const { bandwidth, average, width, actualHeight, codecs, height } of variants) {
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${Math.max(bandwidth, average)},AVERAGE-BANDWIDTH=${average},RESOLUTION=${width}x${actualHeight}${codecs !== undefined ? `,CODECS="${codecs}"` : ''}`,
      `${height}p/${PLAYLIST}`)
  }
  await writeFile(join(dir, MASTER), `${lines.join('\n')}\n`, { flag: 'wx', mode: PRIVATE_FILE })
}

export async function makeHls({ input, dir, source, signal }: Omit<VariantTarget, 'height'>): Promise<void> {
  await mkdir(dir, { mode: PRIVATE_DIR })
  let gpu = mediaConfig.nvenc
  const variants: Variant[] = []
  for (const height of tiers(source.height)) {
    aborted(signal)
    const target = { input, dir: join(dir, `${height}p`), height, source, signal }
    const accelerated = gpu ? await gpuVariant(target) : undefined
    if (accelerated) { variants.push(accelerated); continue }
    gpu = false
    if (!await encodeVariant(target, false)) throw new Error('video encoding failed')
    variants.push(await validateVariant(target))
  }
  checkAlignment(variants, source.fps)
  await writeMaster(dir, variants)
}

/* WHY: Move the master last without replacing another job's artifacts. The caller still rechecks
   the remote source version and atomically publishes its authorized ready manifest. */
export async function publishHls({ staged, dest, signal }: { staged: string; dest: string; signal: AbortSignal }): Promise<void> {
  await mkdir(dest, { mode: PRIVATE_DIR })
  try {
    for (const name of await readdir(staged)) {
      if (name === MASTER) continue
      if (!/^\d+p$/.test(name)) throw new Error('invalid HLS directory')
      for (const file of await readdir(join(staged, name))) {
        aborted(signal)
        await chmod(join(staged, name, file), PRIVATE_FILE)
      }
      // WHY: Move whole directories so the concurrent scratch watchdog does not count duplicate links.
      await rename(join(staged, name), join(dest, name))
    }
    aborted(signal)
    await rename(join(staged, MASTER), join(dest, MASTER))
  } catch (error) {
    await rm(dest, { recursive: true, force: true })
    throw error
  }
}
