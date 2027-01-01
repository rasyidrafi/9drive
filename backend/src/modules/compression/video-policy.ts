// DESIGN: Both sides parse the actual sample entry and independently probe the decoded streams.
export const videoEntries = new Map([
  ['avc1', 'avcC'], ['avc3', 'avcC'], ['hvc1', 'hvcC'], ['hev1', 'hvcC'], ['vp09', 'vpcC'], ['av01', 'av1C'],
])
export const audioEntries = new Map([['mp4a', 'esds'], ['alac', 'alac'], ['fLaC', 'dfLa'], ['Opus', 'dOps']])
export const videoCodecs = new Set(['h264', 'hevc', 'vp9', 'av1'])
export const audioCodecs = new Set(['aac', 'mp3', 'flac', 'alac', 'opus'])
export const decoderList = 'h264,hevc,vp9,av1,libdav1d,libaom-av1,aac,mp3,mp3float,flac,alac,opus,libopus'
export const movieBrands = ['isom', 'iso2', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'av01', 'hvc1', 'hev1']

export const maxDurationSeconds = 10_800
export const outputFps = 30
export const fpsFilter = `fps=${outputFps}:round=up`
export const maxVideoLongSide = 3840
export const maxVideoShortSide = 2160
export const maxVideoPixels = 8_294_400
// WHY: Account for source decoding separately from the output rate. Even 4K60 fits three hours.
const fullResolutionFps = 60
const recordRateLimit = 240
export const decodedPixelBudget = maxVideoPixels * fullResolutionFps * maxDurationSeconds
export const maxFrameRecords = maxDurationSeconds * recordRateLimit
export function videoFrameBudget(width: number, height: number) {
  return Math.min(maxFrameRecords, Math.floor(decodedPixelBudget / (width * height)))
}

export function averageRate(value: unknown): number {
  if (typeof value !== 'string' || !/^\d+\/\d+$/.test(value)) return 0
  const [numerator, denominator] = value.split('/').map(Number)
  const ratio = numerator / denominator
  return denominator > 0 && Number.isFinite(ratio) ? ratio : 0
}

export function cappedRate(video: Record<string, unknown>): boolean {
  return averageRate(video.avg_frame_rate) > outputFps
}

export const videoTimeoutMs = 43_200_000
export const maxMovieHeaderBytes = 67_108_864
export const progressiveField = 0x0100
