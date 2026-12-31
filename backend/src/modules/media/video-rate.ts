export const VIDEO_PLAYBACK_POLICY = 'capped-playback-3'
export const VIDEO_1080_MAX_BPS = 2_400_000
export const VIDEO_720_MAX_BPS = 1_550_000
export const VIDEO_SEGMENT_SECONDS = 4
export const VIDEO_MAX_FPS = 30

export function cappedVideoRate(maxBps: number): string[] {
  return ['-maxrate', String(maxBps), '-bufsize', String(Math.floor(maxBps / 2))]
}
