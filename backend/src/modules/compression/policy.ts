export const compressionTasks = ['image.compress', 'video.compress'] as const
export type CompressionTask = typeof compressionTasks[number]
const bytesPerKiB = 1024n
const bytesPerMiB = bytesPerKiB * bytesPerKiB
const bytesPerGiB = bytesPerMiB * bytesPerKiB
const maxImageMiB = 64n
const maxVideoGiB = 2n
export const maxImageBytes = maxImageMiB * bytesPerMiB
export const maxVideoBytes = maxVideoGiB * bytesPerGiB
export const maxVideoFrames = 20_000
const chunkMiB = 16
export const chunkSize = chunkMiB * Number(bytesPerMiB)
const dayMs = 86_400_000
const reviewDays = 7
export const reviewPeriod = reviewDays * dayMs
const percentageScale = 100n
const maxOutputPercentage = 95n
const emptyBytes = 0n
export function savesEnough(input: bigint, output: bigint) {
  return output > emptyBytes && output * percentageScale <= input * maxOutputPercentage
}

const maxFileNameCodePoints = 255
export function outputName(original: string, { mime, collisionIndex = 0 }: { mime: string; collisionIndex?: number }) {
  const dot = original.lastIndexOf('.')
  const base = (dot > 0 ? original.slice(0, dot) : original).trim() || 'file'
  const suffix = (collisionIndex ? ` (${collisionIndex})` : '') + (mime === 'image/webp' ? '.webp' : '.mp4')
  return Array.from(base).slice(0, maxFileNameCodePoints - suffix.length).join('') + suffix
}
