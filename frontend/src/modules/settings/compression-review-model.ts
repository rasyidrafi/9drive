import { API_URL, formatBytes } from '@/lib/api'

export type CompressionReviewJob = {
  id: string
  fileId: string
  name: string
  mimeType: string
  outputMime: string | null
  originalBytes: string
  outputBytes: string | null
  expiresAt: string | null
  partialFrames?: number | null
}

export type CompressionReviewProps = {
  job: CompressionReviewJob
  onClose: () => void
  onChanged: () => void
}

export type CompressionSide = 'original' | 'output'
export type MediaKind = 'image' | 'video'

const mimeLabels = new Map([
  ['image/avif', 'AVIF'],
  ['image/gif', 'GIF'],
  ['image/heic', 'HEIC'],
  ['image/heif', 'HEIF'],
  ['image/jpeg', 'JPEG'],
  ['image/jpg', 'JPEG'],
  ['image/png', 'PNG'],
  ['image/svg+xml', 'SVG'],
  ['image/tiff', 'TIFF'],
  ['image/webp', 'WebP'],
  ['video/mp4', 'MP4'],
  ['video/quicktime', 'MOV'],
  ['video/webm', 'WebM'],
  ['video/x-matroska', 'MKV'],
])

export function formatCompressionMime(mimeType: string | null | undefined): string {
  const normalized = (mimeType ?? '').split(';')[0].trim().toLowerCase()
  const label = mimeLabels.get(normalized)
  if (label !== undefined) return label
  const subtype = normalized.slice(normalized.indexOf('/') + 1)
  return subtype ? subtype.toUpperCase() : 'Unknown'
}

export function compressionMediaKind(mimeType: string | null | undefined): MediaKind | null {
  const normalized = (mimeType ?? '').trim().toLowerCase()
  if (normalized.startsWith('image/')) return 'image'
  if (normalized.startsWith('video/')) return 'video'
  return null
}

// WHY: Only the short-lived, job-scoped preview token may be put in a media URL.
export function compressionPreviewUrl(
  jobId: string,
  { side, token }: { side: CompressionSide; token: string },
): string {
  return `${API_URL}/compression/jobs/${encodeURIComponent(jobId)}/${side}?token=${encodeURIComponent(token)}`
}

const ZERO_BYTES = 0n
const PERCENT_SCALE = 100n
const MAX_OUTPUT_PERCENT = 95n
const PERCENT_PRECISION = 10

function positiveByteCount(value: string | null | undefined): bigint | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const bytes = BigInt(trimmed)
  return bytes > ZERO_BYTES ? bytes : null
}

export type CompressionSavings = {
  savedBytes: bigint
  percent: number
  meetsThreshold: boolean
}

export function compressionSavings({ originalBytes, outputBytes, kind = 'image' }: {
  originalBytes: string | null | undefined
  outputBytes: string | null | undefined
  kind?: MediaKind
}): CompressionSavings | null {
  const original = positiveByteCount(originalBytes)
  const output = positiveByteCount(outputBytes)
  if (original === null || output === null) return null
  const savedBytes = original - output
  const meetsThreshold = kind === 'video'
    ? output <= original
    : output * PERCENT_SCALE <= original * MAX_OUTPUT_PERCENT
  const percent =
    Number((savedBytes * PERCENT_SCALE * BigInt(PERCENT_PRECISION)) / original) / PERCENT_PRECISION
  return { savedBytes, percent, meetsThreshold }
}

export function reviewBytes(value: string | bigint | null) {
  return formatBytes(value).replace(/(\.\d)0 /, '$1 ')
}

export function describeSavings({
  job,
  outputAvailable,
}: {
  job: CompressionReviewJob
  outputAvailable: boolean
}) {
  if (!outputAvailable)
    return {
      label: 'Unavailable',
      blockedReason: 'Compressed output is unavailable, so the original cannot be replaced.',
    }
  if (job.partialFrames != null) return { label: 'Incomplete output', blockedReason: 'Incomplete output cannot replace the original.' }
  const kind = compressionMediaKind(job.outputMime ?? job.mimeType) ?? 'image'
  const savings = compressionSavings({ originalBytes: job.originalBytes, outputBytes: job.outputBytes, kind })
  if (savings === null)
    return {
      label: 'Unavailable',
      blockedReason: 'The size comparison is unavailable, so the original cannot be replaced.',
    }
  const label =
    savings.savedBytes > ZERO_BYTES
      ? `${reviewBytes(savings.savedBytes)} (${Math.round(savings.percent)}%)`
      : savings.savedBytes === ZERO_BYTES ? 'Same size' : 'Larger than original'
  return {
    label,
    blockedReason: savings.meetsThreshold
      ? ''
      : kind === 'video'
        ? 'The compressed copy is larger than the original.'
        : 'The compressed copy does not meet the required 5% size reduction.',
  }
}

const MINUTE_MS = 60_000
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24

function inUnits(count: number, unit: 'minute' | 'hour' | 'day'): string {
  return `in ${count} ${unit}${count === 1 ? '' : 's'}`
}

export function relativeExpiry(expiresAt: string | null | undefined, now = Date.now()): string {
  const time = Date.parse(expiresAt ?? '')
  if (!Number.isFinite(time)) return ''
  const remaining = time - now
  if (remaining <= 0) return 'expired'
  const minutes = Math.floor(remaining / MINUTE_MS)
  if (minutes < 1) return 'in less than a minute'
  if (minutes < MINUTES_PER_HOUR) return inUnits(minutes, 'minute')
  const hours = Math.floor(minutes / MINUTES_PER_HOUR)
  if (hours < HOURS_PER_DAY) return inUnits(hours, 'hour')
  return inUnits(Math.floor(hours / HOURS_PER_DAY), 'day')
}

export function errorText(reason: unknown, fallback: string): string {
  return reason instanceof Error && reason.message ? reason.message : fallback
}
