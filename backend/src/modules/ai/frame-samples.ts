import { z } from 'zod'
import { MAX_INPUT_FRAMES } from './input-rendition.js'
import { isAdaptiveFaceProfile, MAX_ADAPTIVE_FACE_FRAMES } from './profile-spec.js'

const DIGEST_HEX_LENGTH = 64
const digest = z.string().length(DIGEST_HEX_LENGTH).regex(/^[0-9a-f]+$/)
const frameSample = z.strictObject({
  digest,
  timestampMs: z.int().min(0),
})

export type FrameSample = z.infer<typeof frameSample>
const frameSamplesSchema = z.array(frameSample).max(MAX_ADAPTIVE_FACE_FRAMES)

export type FrameManifestProfile = {
  task: string
  modelId: string
  modelRevision: string
  maxFrames: number
  sampling: string
  adapter: string
  releaseLock: string | null
}

/* WHY: Structural parsing is separate from authorization. Legacy string
 * digests, extra keys, or
 * non-chronological order are never guessed at. Any malformed entry makes the
 * whole list unusable, so callers fail closed instead of seeking wrongly. */
export function parseFrameSamples(value: unknown): FrameSample[] {
  const parsed = frameSamplesSchema.safeParse(value)
  if (!parsed.success) return []
  const { data } = parsed
  let previous = -1
  for (const sample of data) {
    // WHY: Strict chronological order; out-of-order rows are never re-sorted.
    if (sample.timestampMs < previous) return []
    previous = sample.timestampMs
  }
  return data
}

function profileFrameLimit(profile: FrameManifestProfile): number | undefined {
  if (profile.task === 'face.analysis' && isAdaptiveFaceProfile(profile)) {
    return profile.sampling === 'face-adaptive-v2' && profile.adapter === 'yunet-edgeface-s-gamma-v1' &&
      profile.releaseLock === 'edgeface-release-v2' && profile.maxFrames === MAX_ADAPTIVE_FACE_FRAMES
      ? MAX_ADAPTIVE_FACE_FRAMES
      : undefined
  }
  return Number.isSafeInteger(profile.maxFrames) && profile.maxFrames >= 1 && profile.maxFrames <= MAX_INPUT_FRAMES
    ? profile.maxFrames
    : undefined
}

/* WHY: Historical and unbound reads keep the four-frame ceiling. The twelve
 * frame path requires a pinned, exact adaptive face profile. */
export function parseFrameSamplesForProfile(value: unknown, profile?: FrameManifestProfile): FrameSample[] {
  const samples = parseFrameSamples(value)
  const limit = profile === undefined ? MAX_INPUT_FRAMES : profileFrameLimit(profile)
  return limit !== undefined && samples.length <= limit ? samples : []
}
