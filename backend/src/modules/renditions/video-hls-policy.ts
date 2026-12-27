const LADDER = {
  low: { height: 360, bitrate: 600_000 },
  sd: { height: 480, bitrate: 1_200_000 },
  hd: { height: 720, bitrate: 2_500_000 },
  fullHd: { height: 1080, bitrate: 5_000_000 },
}
const MIN_BITRATE = 100_000

export const HLS_DEFAULT_TIERS = [LADDER.hd.height, LADDER.fullHd.height]
export const HLS_SEGMENT_SECONDS = 4
export const HLS_AUDIO_BITRATE = 128_000

export function hlsVideoBitrate(height: number): number {
  const tier = Object.values(LADDER).find(candidate => candidate.height === height)
  return tier?.bitrate ?? Math.max(MIN_BITRATE, Math.round(LADDER.low.bitrate * height / LADDER.low.height))
}
