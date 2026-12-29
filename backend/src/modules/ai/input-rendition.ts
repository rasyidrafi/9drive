import { createHash } from 'node:crypto'
import type { ProfileSpec } from './profile-catalog.js'

const BYTES_PER_MIB = 1_048_576
const PREVIEW_LIMIT_MIB = 2
export const MAX_PREVIEW_BYTES = PREVIEW_LIMIT_MIB * BYTES_PER_MIB
export const MAX_INPUT_FRAMES = 4
const DETAILED_EDGE_PX = 1536
const COMPACT_EDGE_PX = 384

export function frameDigest(frame: Buffer): string {
  // WHY: Bind the exact delivered WebP canvas, not its index, PTS, or pre-encoding pixels.
  return createHash('sha256').update(frame).digest('hex')
}

/* WHY: The leased task alone selects the rendition. Workers cannot request a size
 * or choose a different rendition by changing the input URL or headers. */
export function inputRendition(task: string, profile?: ProfileSpec) {
  // DESIGN: Only call after matching the job's task/model/revision to a valid grant.
  const detailed = profile ? profile.rendition === 'preview-1536' : task === 'image.ocr' || task === 'face.analysis'
  return {
    adaptiveFace: task === 'face.analysis' && profile?.sampling === 'face-adaptive-v2',
    edge: detailed ? DETAILED_EDGE_PX : COMPACT_EDGE_PX,
    descriptor: {
      type: 'image',
      rendition: detailed ? 'preview-1536' : 'preview-384',
      mimeType: 'image/webp',
    },
  } as const
}
