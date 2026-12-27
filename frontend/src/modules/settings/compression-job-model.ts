import { formatBytes } from '@/lib/api'
import { compressionSavings, type CompressionJob } from './compression'

const ZERO_BYTES = 0n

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

const skipExplanations = new Map([
  ['NORMALIZATION_FAILED', 'The media could not be decoded or converted safely. The original is unchanged.'],
  ['UNSUPPORTED', 'The worker did not report which compatibility check failed.'],
  ['INSUFFICIENT_SAVINGS', 'The result would save less than 5% of the original size.'],
  ['INPUT_SIZE', 'The input exceeds the 64 MiB image or 2 GiB video limit.'],
  ['IMAGE_STRUCTURE', 'The image format, embedded data or animation is unsupported.'],
  ['IMAGE_PIXELS', 'The image exceeds 64 megapixels across all frames.'],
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
])

export function compressionSkipExplanation(code: string) {
  return skipExplanations.get(code) ?? 'The worker could not safely compress this file.'
}
