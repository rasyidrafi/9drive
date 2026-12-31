export const compressionTasks = ['image.compress', 'video.compress'] as const
export type CompressionTask = typeof compressionTasks[number]
export const outputFormats = ['image/webp', 'image/avif', 'video/webm', 'video/mp4'] as const
export type OutputMime = typeof outputFormats[number]
export function isOutputMime(value: unknown): value is OutputMime {
  return outputFormats.some(mime => mime === value)
}
export function acceptsOutput(task: string, mime: unknown): mime is OutputMime {
  if (!isOutputMime(mime)) return false
  return mime.startsWith('video/') ? task === 'video.compress' : task === 'image.compress'
}
export function outputExtension(mime: string) {
  if (mime === 'image/avif') return 'avif'
  if (mime === 'video/webm') return 'webm'
  if (mime === 'image/webp') return 'webp'
  if (mime === 'video/mp4') return 'mp4'
  throw new Error('Unsupported compression output type')
}
const bytesPerKiB = 1024n
const bytesPerMiB = bytesPerKiB * bytesPerKiB
const bytesPerGiB = bytesPerMiB * bytesPerKiB
const maxBufferedImageMiB = 64n
const maxMediaGiB = 10n
export const maxBufferedImageBytes = maxBufferedImageMiB * bytesPerMiB
export const maxVideoBytes = maxMediaGiB * bytesPerGiB
export const maxImageInputBytes = maxMediaGiB * bytesPerGiB
const chunkMiB = 16
export const chunkSize = chunkMiB * Number(bytesPerMiB)
const dayMs = 86_400_000
const reviewDays = 7
export const reviewPeriod = reviewDays * dayMs
const percentageScale = 100n
const maxOutputPercentage = 95n
const emptyBytes = 0n
export function maxCompressionOutputBytes(task: string, input: bigint) {
  if (task === 'video.compress') return input
  if (task === 'image.compress') return input * maxOutputPercentage / percentageScale
  return emptyBytes
}

export function acceptsOutputSize({ task, input, output }: { task: string; input: bigint; output: bigint }) {
  return output > emptyBytes && output <= maxCompressionOutputBytes(task, input)
}

const maxFileNameCodePoints = 255
export function outputName(original: string, { mime, collisionIndex = 0 }: { mime: string; collisionIndex?: number }) {
  const dot = original.lastIndexOf('.')
  const base = (dot > 0 ? original.slice(0, dot) : original).trim() || 'file'
  const suffix = `${collisionIndex ? ` (${collisionIndex})` : ''}.${outputExtension(mime)}`
  return Array.from(base).slice(0, maxFileNameCodePoints - suffix.length).join('') + suffix
}
