export const video720 = 720
export const video1080 = 1080
const video1080LongAxis = 1920
export const videoTierAspectRatio = video1080LongAxis / video1080
export type PlaybackTier = typeof video720 | typeof video1080

export function readPlaybackTiers(qualities: unknown): PlaybackTier[] {
  if (!Array.isArray(qualities)) return []
  const items: unknown[] = qualities
  return [...new Set(items.filter(tier => tier === video720 || tier === video1080))]
}
