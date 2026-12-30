import { formatBytes } from '@/lib/api'
import { compressionSavings, type CompressionJob } from './compression'

const ZERO_BYTES = 0n
const MILLISECONDS_PER_SECOND = 1_000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60
const SECONDS_PER_HOUR = SECONDS_PER_MINUTE * MINUTES_PER_HOUR
const PERCENT_DECIMAL_FACTOR = 10
export const COMPRESSION_PROGRESS_MIN = 0
export const COMPRESSION_PROGRESS_MAX = 100

export function compressionJobLabel(job: Pick<CompressionJob, 'name'>) {
  return job.name === '' ? 'Untitled file' : job.name
}

export function compressionJobSavingsText(
  job: Pick<CompressionJob, 'originalBytes' | 'outputBytes'>,
) {
  const savings = compressionSavings(job.originalBytes, job.outputBytes)
  if (savings === null) return '—'
  if (savings.bytes > ZERO_BYTES) return `${formatBytes(savings.bytes)} (${savings.percent})`
  return `No savings (${savings.percent})`
}

function parseCompressionTimestamp(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value === '') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? timestamp : null
}

export function compressionJobProgressPercent(
  job: Pick<CompressionJob, 'progressPercent'>,
): number | null {
  const value = job.progressPercent
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (value < COMPRESSION_PROGRESS_MIN || value > COMPRESSION_PROGRESS_MAX) return null
  return value
}

export function compressionJobEtaSeconds(job: Pick<CompressionJob, 'etaSeconds'>): number | null {
  const value = job.etaSeconds
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return value
}

// WHY: Processing time starts at startedAt and ends before validation or review waiting.
export function compressionJobElapsedSeconds(
  job: Pick<CompressionJob, 'status' | 'startedAt' | 'processingFinishedAt'>,
  now = Date.now(),
): number | null {
  const startedAt = parseCompressionTimestamp(job.startedAt)
  if (startedAt === null) return null
  const finishedAt = parseCompressionTimestamp(job.processingFinishedAt)
  if (finishedAt !== null) {
    if (finishedAt < startedAt) return null
    return Math.floor((finishedAt - startedAt) / MILLISECONDS_PER_SECOND)
  }
  if (job.status !== 'leased' || !Number.isFinite(now) || now < startedAt) return null
  return Math.floor((now - startedAt) / MILLISECONDS_PER_SECOND)
}

export function formatCompressionDuration(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—'
  const totalSeconds = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(totalSeconds / SECONDS_PER_HOUR)
  const minutes = Math.floor((totalSeconds % SECONDS_PER_HOUR) / SECONDS_PER_MINUTE)
  const remainder = totalSeconds % SECONDS_PER_MINUTE
  const parts: string[] = []
  if (hours > 0) parts.push(`${hours}h`)
  if (minutes > 0) parts.push(`${minutes}m`)
  if (remainder > 0 || parts.length === 0) parts.push(`${remainder}s`)
  return parts.join(' ')
}

export function formatCompressionPercent(percent: number): string {
  if (!Number.isFinite(percent)) return '—'
  const rounded = Number.isInteger(percent)
    ? percent
    : Math.round(percent * PERCENT_DECIMAL_FACTOR) / PERCENT_DECIMAL_FACTOR
  return `${rounded}%`
}

export function formatCompressionEta(seconds: number): string {
  return `~${formatCompressionDuration(seconds)} left`
}

const stageLabels = new Map([
  ['download', 'Downloading original'], ['processing', 'Processing media'],
  ['remuxing', 'Remuxing'], ['encoding', 'Encoding'], ['hashing', 'Checking output'],
  ['upload', 'Uploading result'], ['finishing', 'Submitting for validation'],
])

export function compressionStageLabel(job: Pick<CompressionJob, 'stage'>) {
  return stageLabels.get(job.stage ?? '') ?? ''
}

export function compressionTransferSummary(job: CompressionJob) {
  if (job.stage !== 'download' && job.stage !== 'remuxing' && job.stage !== 'upload') return ''
  const total = job.stage === 'upload' ? job.outputBytes : job.originalBytes
  if (job.transferredBytes === undefined || total === null) return ''
  const amount = `${formatBytes(job.transferredBytes)} of ${formatBytes(total)}`
  return job.bytesPerSecond === undefined ? amount : `${amount} · ${formatBytes(job.bytesPerSecond)}/s`
}

export function compressionJobProgressSummary(
  job: Pick<CompressionJob, 'progressPercent' | 'etaSeconds' | 'stage'>,
): string {
  const progress = compressionJobProgressPercent(job)
  const etaSeconds = compressionJobEtaSeconds(job)
  const parts: string[] = []
  const stage = compressionStageLabel(job)
  if (stage !== '') parts.push(stage)
  if (progress !== null) parts.push(formatCompressionPercent(progress))
  if (etaSeconds !== null) parts.push(`ETA ${formatCompressionEta(etaSeconds)}`)
  return parts.join(' · ')
}

const skipExplanations = new Map([
  ['UPLOAD_DIGEST_MISMATCH', 'Stored bytes differ from the selected file. Upload it again.'],
  ['DIRECT_STORAGE_UNSUPPORTED', 'Storage must support signed HTTPS S3 transfers and conditional reads or dated proofs. Check the account before retrying.'],
  ['NOT_VISUAL_MEDIA', 'Verification found no image or video to compress. The original is unchanged.'],
  ['NORMALIZATION_FAILED', 'The media could not be decoded or converted safely. The original is unchanged.'],
  ['INVALID_CONTAINER', 'The media container is invalid or cannot be safely read.'],
  ['DECODE_FAILED', 'The media could not be decoded safely.'],
  ['WORKER_CAPACITY', 'Waiting for worker resources. Compression will retry automatically.'],
  ['RESOURCE_LIMIT_EXCEEDED', 'The media exceeds the safe decoding limits. The original is unchanged.'],
  ['INSUFFICIENT_DISK_SPACE', 'The worker did not have enough disk space. This does not mean the original is damaged.'],
  ['UNSUPPORTED', 'The worker did not report which compatibility check failed.'],
  ['INSUFFICIENT_SAVINGS', 'The compressed output did not meet the required size reduction. The original is unchanged.'],
  ['INPUT_SIZE', 'The input exceeds the 10 GiB media limit.'],
  ['IMAGE_STRUCTURE', 'The image format, embedded data or animation is unsupported.'],
  ['IMAGE_PIXELS', 'The image exceeds the supported pixel budget.'],
  ['IMAGE_METADATA', 'The image dimensions, color profile or metadata could not be safely converted.'],
  ['IMAGE_ROUNDTRIP', 'The WebP did not preserve the required pixels, animation or metadata.'],
  ['IMAGE_HEIF', 'This HEIF image has an unsupported layout or color format.'],
  ['VIDEO_CONTAINER', 'The file does not have a supported self-contained MP4 or MOV structure.'],
  ['VIDEO_BOX', 'The container has an unrecognized MP4 box that could be lost during conversion.'],
  ['VIDEO_EDIT_LIST', 'This video uses an unsupported edit list or playback rate.'],
  ['VIDEO_SAMPLE_ENTRY', 'The video or audio track uses an unsupported sample format.'],
  ['VIDEO_TAG', 'A metadata tag is unsupported, duplicated or invalid.'],
  ['VIDEO_BRAND', 'The MP4 or MOV file identifies an unsupported container variant.'],
  ['VIDEO_REFERENCE', 'The movie references external media instead of containing all its data.'],
  ['VIDEO_PROBE', 'The decoder could not read the video stream information.'],
  ['VIDEO_TRACKS', 'The video has unsupported tracks or chapters.'],
  ['VIDEO_METADATA', 'The video has unsupported stream metadata, orientation or timestamps.'],
  ['VIDEO_CODEC', 'The video codec must be H.264, HEVC, VP9 or AV1.'],
  ['VIDEO_AUDIO', 'Audio must be compatible mono or stereo at 44.1 or 48 kHz.'],
  ['VIDEO_COLOR', 'The video must be progressive 8-bit SDR in YUV 4:2:0.'],
  ['VIDEO_GEOMETRY', 'The video needs even dimensions within landscape or portrait 4K.'],
  ['VIDEO_RATE', 'The video frame rate could not be determined.'],
  ['VIDEO_DURATION', 'The duration is invalid or exceeds three hours.'],
  ['VIDEO_BUDGET', 'Decoding this many frames at this resolution exceeds the processing budget.'],
  ['VIDEO_BITSTREAM', 'The video contains unsupported bitstream data.'],
  ['VIDEO_SEI', 'The video contains embedded data the encoder cannot safely preserve.'],
  ['VIDEO_FRAMES', 'The decoded frames, timestamps or embedded data failed inspection.'],
  ['VIDEO_AUDIO_PACKETS', 'The original AAC audio packets could not be verified.'],
  ['OUTPUT_METADATA', 'The output did not preserve the required stream properties or metadata.'],
  ['OUTPUT_TIMING', 'The output frame timing did not match the expected timeline.'],
  ['OUTPUT_SEI', 'The output did not preserve the required embedded video data.'],
  ['OUTPUT_AUDIO', 'The output did not preserve the original AAC packets.'],
  ['WORKER_FAILED', 'The worker stopped unexpectedly. The original is unchanged. You can retry compression.'],
  ['OUTPUT_FAILED', 'The compressed result could not be verified after encoding. The original is unchanged.'],
  ['PUBLICATION_BLOCKED', 'The compressed result is ready, but publication is temporarily blocked. It will retry automatically. Check storage if this continues.'],
  ['LEASE_EXPIRED', 'Processing took too long and the job was returned to the queue.'],
  ['COMPRESSION_STALE', 'The file changed while it was being processed. Queue compression again.'],
])

export function compressionSkipExplanation(code: string) {
  return skipExplanations.get(code) ?? 'The worker could not safely compress this file.'
}
