export const compressionTasks = ['image.compress', 'video.compress'] as const
export type CompressionTask = typeof compressionTasks[number]
export const maxImageBytes = 64n * 1024n * 1024n
export const maxVideoBytes = 2n * 1024n * 1024n * 1024n
export const maxVideoFrames = 20_000
export const chunkSize = 16 * 1024 * 1024
export const reviewPeriod = 7 * 86400_000
export function savesEnough(input: bigint, output: bigint) {
  return output > 0n && output * 100n <= input * 95n
}

// MySQL VARCHAR limits count code points, not UTF-16 code units.
export function outputName(original: string, mime: string, n = 0) {
  const dot = original.lastIndexOf('.')
  const base = (dot > 0 ? original.slice(0, dot) : original).trim() || 'file'
  const suffix = (n ? ` (${n})` : '') + (mime === 'image/webp' ? '.webp' : '.mp4')
  return Array.from(base).slice(0, 255 - suffix.length).join('') + suffix
}
