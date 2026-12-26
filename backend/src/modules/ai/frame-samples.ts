import { z } from 'zod'
import { MAX_INPUT_FRAMES } from './input-rendition.js'

const DIGEST_HEX_LENGTH = 64
const digest = z.string().length(DIGEST_HEX_LENGTH).regex(/^[0-9a-f]+$/)
const frameSample = z.strictObject({
  digest,
  timestampMs: z.int().min(0),
})

type FrameSample = z.infer<typeof frameSample>
const frameSamplesSchema = z.array(frameSample).max(MAX_INPUT_FRAMES)

/* WHY: Persisted samples are strict: legacy string digests, extra keys, or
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
