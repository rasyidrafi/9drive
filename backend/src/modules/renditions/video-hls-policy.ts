import { VIDEO_1080_MAX_BPS, VIDEO_720_MAX_BPS, VIDEO_SEGMENT_SECONDS } from '../media/video-rate.js'

export const VIDEO_720_TIER = 720
export const VIDEO_1080_TIER = 1080
const VIDEO_1080_LONG_AXIS = 1920
const TIER_ASPECT_RATIO = VIDEO_1080_LONG_AXIS / VIDEO_1080_TIER
export const HLS_DEFAULT_TIERS = [VIDEO_720_TIER, VIDEO_1080_TIER] as const
export const HLS_SEGMENT_SECONDS = VIDEO_SEGMENT_SECONDS
export const HLS_AUDIO_BITRATE = 128_000

export function hlsVideoBitrate(tier: number): number {
  return tier <= VIDEO_720_TIER ? VIDEO_720_MAX_BPS : VIDEO_1080_MAX_BPS
}

export function tierBox({ width, height }: { width: number; height: number }, tier: number) {
  const long = Math.round(tier * TIER_ASPECT_RATIO)
  return width >= height ? { width: long, height: tier } : { width: tier, height: long }
}

export function fitsTier(shape: { width: number; height: number }, tier: number): boolean {
  const box = tierBox(shape, tier)
  return shape.width <= box.width && shape.height <= box.height
}
