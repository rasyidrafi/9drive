import { lstat } from 'node:fs/promises'
import { maxCompressionOutputBytes } from '../compression/policy.js'
import { input, maxReport, movie, videoFilters, type Movie } from '../compression/movie-source.js'
import type { Asset } from '../compression/validate.js'
import { decodeView } from '../compression/validate-video-container.js'
import { runCappedEncode, runProcess } from '../compression/validate-video-process.js'
import { unsafe } from '../compression/validate-io.js'
import type { CompressionEngineOptions } from './engine.js'
import { videoProgress } from './video-progress.js'
import { cappedVideoRate, VIDEO_MAX_FPS, VIDEO_SEGMENT_SECONDS } from '../media/video-rate.js'

const AOM = 'libaom-av1'
const COMPRESSION_VIDEO_MAX_BPS = 2_400_000
const EMPTY_BYTES = 0n
const FIRST_EXCESS_BYTE = 1n

export type VideoEncoder = 'libx264' | 'libsvtav1' | typeof AOM | 'av1_nvenc' | 'h264_nvenc' | 'hevc_nvenc'
export type VideoSettings = { encoder: VideoEncoder; preset: string; crf: number; threads: number; preserveAac?: boolean }
export const defaultVideoSettings: VideoSettings = { encoder: 'libsvtav1', preset: '7', crf: 37, threads: 2 }

const AOM_DEFAULT_PRESET = 5
const SVT_DEFAULT_PRESET = 7
const SVT_MAX_PRESET = 13
const AOM_MAX_PRESET = 8
const AOM_DEFAULT_CRF = 30
const DEFAULT_CRF = 37
const MP4_DEFAULT_CQ = 24
const X264_DEFAULT_CRF = 26
const H26X_OR_NVENC_MAX_CRF = 51
const x264Presets = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'])
const MAX_CRF = 63
const MAX_THREADS = 64

function integer(value: string | undefined, { fallback, min, max, name }: {
  fallback: number; min: number; max: number; name: string
}): number {
  if (value === undefined) return fallback
  if (!/^(0|[1-9][0-9]*)$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error(`Invalid ${name} configuration.`)
  }
  return Number(value)
}

export function videoOutput(encoder: VideoEncoder) {
  return encoder === 'libx264' || encoder === 'hevc_nvenc' || encoder === 'h264_nvenc'
    ? { mime: 'video/mp4', audio: 'aac' } as const
    : { mime: 'video/webm', audio: 'libopus' } as const
}

function videoPreset(encoder: VideoEncoder, configured: string | undefined): string {
  if (encoder === 'libx264') {
    const preset = configured ?? 'veryfast'
    if (!x264Presets.has(preset)) throw new Error('Invalid VIDEO_PRESET configuration.')
    return preset
  }
  if (encoder.endsWith('_nvenc')) {
    const preset = configured ?? 'p4'
    if (!/^p[1-7]$/.test(preset)) throw new Error('Invalid VIDEO_PRESET configuration.')
    return preset
  }
  return String(integer(configured, { fallback: encoder === AOM ? AOM_DEFAULT_PRESET : SVT_DEFAULT_PRESET, min: 0,
    max: encoder === AOM ? AOM_MAX_PRESET : SVT_MAX_PRESET, name: 'VIDEO_PRESET' }))
}

function defaultQuality(encoder: VideoEncoder) {
  if (encoder === 'libx264') return X264_DEFAULT_CRF
  if (videoOutput(encoder).mime === 'video/mp4') return MP4_DEFAULT_CQ
  return encoder === AOM ? AOM_DEFAULT_CRF : DEFAULT_CRF
}

function videoQuality(encoder: VideoEncoder, configured: string | undefined): number {
  // WHY: Lossless x264 disables VBV rather than honoring the max rate.
  return integer(configured, { fallback: defaultQuality(encoder), min: encoder === 'libx264' ? 1 : 0,
    max: encoder === 'libsvtav1' || encoder === AOM ? MAX_CRF : H26X_OR_NVENC_MAX_CRF, name: 'VIDEO_CRF' })
}

export function videoSettings(env: NodeJS.ProcessEnv): VideoSettings {
  const encoder = env.VIDEO_ENCODER ?? 'libsvtav1'
  if (encoder !== 'libx264' && encoder !== 'libsvtav1' && encoder !== AOM && encoder !== 'av1_nvenc' &&
      encoder !== 'hevc_nvenc' && encoder !== 'h264_nvenc') throw new Error('Invalid VIDEO_ENCODER configuration.')
  return { encoder, preset: videoPreset(encoder, env.VIDEO_PRESET),
    crf: videoQuality(encoder, env.VIDEO_CRF),
    threads: integer(env.VIDEO_THREADS, { fallback: 2, min: 1, max: MAX_THREADS, name: 'VIDEO_THREADS' }) }
}

export function encoderArgs(settings: VideoSettings): string[] {
  const { encoder, preset, crf, threads } = settings
  if (encoder === 'libsvtav1') return ['-c:v', encoder, '-preset', preset, '-svtav1-params', `lp=${threads}`, '-crf', String(crf)]
  if (encoder === AOM) return ['-c:v', encoder, '-row-mt', '1', '-cpu-used', preset, '-crf', String(crf)]
  const rateControl = encoder === 'libx264' ? ['-crf', String(crf)] : ['-rc', 'vbr', '-cq', String(crf)]
  const args = ['-c:v', encoder, '-preset', preset, ...rateControl]
  // WHY: Strip encoder SEI from normalized copies rather than relaxing the verifier or changing preservation jobs.
  if (encoder === 'hevc_nvenc') return [...args, '-bsf:v', 'filter_units=remove_types=39|40']
  if (encoder === 'libx264' || encoder === 'h264_nvenc') return [...args, '-bsf:v', 'filter_units=remove_types=6']
  return args
}

const probeTimeoutMs = 10_000
const MAX_PROGRESS_BYTES = 16_777_216
// WHY: Only this worker needs its configured encoders. Do not advertise a missing video engine.
export async function requireVideoEncoders(encoder: VideoEncoder) {
  const { stdout } = await runProcess({ program: 'ffmpeg', args: ['-nostdin', '-hide_banner', '-encoders'],
    assets: [], signal: AbortSignal.timeout(probeTimeoutMs), outputLimit: maxReport })
  if (!stdout.includes(` ${encoder} `) || !stdout.includes(` ${videoOutput(encoder).audio} `)) throw new Error('Missing video encoder.')
  if (encoder.endsWith('_nvenc')) {
    await runProcess({ program: 'ffmpeg', args: ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=size=320x240:rate=1',
      '-frames:v', '1', '-c:v', encoder, '-f', 'null', '-'], assets: [], signal: AbortSignal.timeout(probeTimeoutMs), outputLimit: maxReport })
  }
}

function rateArgs(encoder: VideoEncoder): string[] {
  // WHY: libaom's unconstrained quality mode ignores VBV; capped CQ requires a nonzero target.
  if (encoder === AOM) return ['-b:v', String(COMPRESSION_VIDEO_MAX_BPS), ...cappedVideoRate(COMPRESSION_VIDEO_MAX_BPS)]
  // WHY: SVT uses capped CRF with a zero target. Its default initial buffer needs at least one second.
  if (encoder === 'libsvtav1') return ['-b:v', '0', '-maxrate', String(COMPRESSION_VIDEO_MAX_BPS), '-bufsize', String(COMPRESSION_VIDEO_MAX_BPS)]
  return ['-b:v', '0', ...cappedVideoRate(COMPRESSION_VIDEO_MAX_BPS)]
}

function h264Keyframes(encoder: VideoEncoder): string[] {
  if (encoder !== 'libx264' && encoder !== 'h264_nvenc') return []
  return ['-g', String(VIDEO_MAX_FPS * VIDEO_SEGMENT_SECONDS), '-sc_threshold', '0', '-flags', '+cgop',
    '-force_key_frames', `expr:gte(t,n_forced*${VIDEO_SEGMENT_SECONDS})`,
    ...(encoder === 'h264_nvenc' ? ['-forced-idr', '1'] : ['-x264-params', 'open-gop=0:scenecut=0'])]
}

function conversionArgs({ video, audio, rate }: Movie, settings: VideoSettings) {
  const { audio: audioEncoder, mime } = videoOutput(settings.encoder)
  const mp4 = mime === 'video/mp4'
  const mux = mp4 ? ['-tag:v', settings.encoder === 'hevc_nvenc' ? 'hvc1' : 'avc1', '-movflags', '+faststart', '-f', 'mp4'] : ['-f', 'webm']
  const audioOptions = mp4 ? ['-b:a', '160k'] : ['-b:a', '96k', '-vbr', 'on']
  const audioArgs = settings.preserveAac && audio?.codec_name === 'aac' ? ['-c:a', 'copy'] :
    ['-c:a', audioEncoder, ...audioOptions, '-ac', '2', '-ar', '48000']
  return ['-nostdin', '-xerror', '-filter_threads', '1', ...input, '-map', `0:${video.index}`,
    ...(audio ? ['-map', `0:${audio.index}`, ...audioArgs] : []),
    '-map_metadata', '-1', '-map_chapters', '-1', '-vf', videoFilters(rate), '-fps_mode', 'passthrough',
    // WHY: Use the WebM clock rather than rounding variable timestamps to whole average frames.
    ...(mp4 ? [] : ['-enc_time_base:v', '1:1000']), ...encoderArgs(settings), ...rateArgs(settings.encoder), ...h264Keyframes(settings.encoder), '-threads:v', String(settings.threads), ...mux]
}

function encodeOptions({ original, maxBytes, signal, output, settings, onProgress }:
  Omit<CompressionEngineOptions, 'onRemux'> & { original: Movie; maxBytes: bigint; settings: VideoSettings }) {
  const progress = onProgress ? ['-nostats', '-stats_period', '5', '-progress', 'pipe:1'] : []
  return {
    args: [...progress, ...conversionArgs(original, settings), '-fs', String(maxBytes + FIRST_EXCESS_BYTE), '-n', output],
    // WHY: Suppress SVT startup banners, not errors. Other processes keep their clean environment.
    logSettings: settings.encoder === 'libsvtav1' ? { SVT_LOG: '1' } : undefined,
    consume: onProgress ? videoProgress(original.duration, onProgress) : undefined,
    signal, outputLimit: onProgress ? MAX_PROGRESS_BYTES : maxReport,
  }
}

export async function normalizeVideo(source: Asset, options: CompressionEngineOptions & { settings: VideoSettings }) {
  const { signal, output, onProgress, onRemux } = options
  const view = await decodeView(source, { signal, onRemux })
  const original = await movie(view, signal)
  onProgress?.(undefined)
  const maxBytes = maxCompressionOutputBytes('video.compress', source.size)
  const result = await runCappedEncode(view, encodeOptions({ ...options, original, maxBytes }))
  const hash = result.hashes.at(0)
  if (result.stderr.trim() || (hash !== undefined && hash !== original.hash)) unsafe()
  const candidate = await lstat(output, { bigint: true })
  if (!candidate.isFile() || candidate.size <= EMPTY_BYTES) unsafe()
  if (candidate.size > maxBytes) return 'insufficient'
  if (hash === undefined) unsafe()
  return 'encoded'
}
