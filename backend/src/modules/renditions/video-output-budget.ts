import { mediaConfig } from '../../config/media.js'
import { HLS_AUDIO_BITRATE, HLS_SEGMENT_SECONDS, hlsVideoBitrate } from './video-hls-policy.js'
import { BITS_PER_BYTE } from './video-source.js'

const MAX_VIDEO_FILE_BYTES = 17_179_869_184
const MAX_VIDEO_TOTAL_BYTES = 34_359_738_368
export const MAX_VIDEO_OUTPUT_FILES = 7_300
const MAX_HLS_DURATION_SECONDS = 14_400
const PER_TIER_EXTRA_FILES = 3
const BASE_OUTPUT_FILES = 2
const STORYBOARD_FILES = 2

export type VideoOutputLimits = { fileBytes: number; totalBytes: number; files: number }

function configuredBytes(raw: string | undefined, { name, limit }: { name: string; limit: number }): number {
  if (raw === undefined) return limit
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`invalid ${name}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value > limit) throw new Error(`invalid ${name}`)
  return value
}

export function videoOutputLimits(): VideoOutputLimits {
  return {
    fileBytes: configuredBytes(mediaConfig.videoOutputFileBytes, { name: 'VIDEO_OUTPUT_FILE_BYTES', limit: MAX_VIDEO_FILE_BYTES }),
    totalBytes: configuredBytes(mediaConfig.videoOutputTotalBytes, { name: 'VIDEO_OUTPUT_TOTAL_BYTES', limit: MAX_VIDEO_TOTAL_BYTES }),
    files: MAX_VIDEO_OUTPUT_FILES,
  }
}

export function preflightVideoOutput(options: {
  duration: number; tiers: number[]; remuxBytes: number; storyboard: boolean; limits: VideoOutputLimits
}): void {
  const { duration, tiers, remuxBytes, storyboard, limits } = options
  if (!Number.isFinite(duration) || duration <= 0 || (tiers.length && duration > MAX_HLS_DURATION_SECONDS)) throw new Error('video output budget exceeded')
  const files = tiers.length * (Math.ceil(duration / HLS_SEGMENT_SECONDS) + PER_TIER_EXTRA_FILES) + BASE_OUTPUT_FILES + (storyboard ? STORYBOARD_FILES : 0)
  const bitrate = tiers.reduce((sum, height) => sum + hlsVideoBitrate(height) + HLS_AUDIO_BITRATE, 0)
  const estimatedBytes = remuxBytes + Math.ceil(duration * bitrate / BITS_PER_BYTE)
  if (files > limits.files || remuxBytes > limits.fileBytes || estimatedBytes > limits.totalBytes) {
    throw new Error('video output budget exceeded')
  }
}
