import { z } from 'zod'
import { MAX_FACE_BINARY_BYTES } from './frame-wire.js'
import { MAX_INPUT_FRAMES, MAX_PREVIEW_BYTES } from './input-rendition.js'

const variants = {
  'compact-sampled-v1': { task: 'image.classification', maxFrames: MAX_INPUT_FRAMES },
  'compact-first-v1': { task: 'image.caption', maxFrames: 1 },
  'detailed-exact-v1': { task: 'image.ocr', maxFrames: MAX_INPUT_FRAMES },
} as const

type Variant = keyof typeof variants

export function preparedVariant(task: string): Variant | undefined {
  switch (task) {
    case 'image.classification':
    case 'image.object_detection': return 'compact-sampled-v1'
    case 'image.caption': return 'compact-first-v1'
    case 'image.ocr': return 'detailed-exact-v1'
    default: return undefined
  }
}

export function preparationSpec(variant: string) {
  return Object.hasOwn(variants, variant) ? variants[variant as Variant] : undefined
}

const cutoff = z.iso.datetime()
export function preparedInputCutoff(value: string | undefined): Date | undefined {
  if (value === undefined || value === '') return undefined
  if (!cutoff.safeParse(value).success) throw new Error('AI_PREPARED_PREVIEWS_AFTER must be a UTC ISO 8601 timestamp')
  return new Date(value)
}

const dispatchId = z.uuid()
const digest = z.string().regex(/^[a-f0-9]{64}$/)
const frames = z.array(z.strictObject({
  key: z.string(), digest, bytes: z.int().positive().max(MAX_PREVIEW_BYTES),
  mime: z.literal('image/webp'), timestampMs: z.int().nonnegative(),
})).min(1).max(MAX_INPUT_FRAMES)

export function parsePreparedFrames({ value, processingJobId, variant }: {
  value: unknown; processingJobId: string; variant: string
}) {
  const parsed = frames.safeParse(value)
  const spec = preparationSpec(variant)
  if (!parsed.success || !spec || !dispatchId.safeParse(processingJobId).success || parsed.data.length > spec.maxFrames) return null
  let total = 0
  let last = -1
  for (const [index, frame] of parsed.data.entries()) {
    if (frame.key !== `.9drive-private/processing/${processingJobId}/frame-${index}.webp/${frame.digest}` || frame.timestampMs < last) return null
    total += frame.bytes
    last = frame.timestampMs
  }
  return total <= MAX_FACE_BINARY_BYTES ? parsed.data : null
}
