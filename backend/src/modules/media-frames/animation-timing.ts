import { parseGif } from './animation-gif.js'
import { parseWebp } from './animation-webp.js'
import { maxAnimationFrames, maxImageBytes } from './timeline.js'

const metadataTimeoutMs = 1000
const maxDurationMs = 120_000

// WHY: The complete cycle is in the container headers. No pixel decode or second provider read is needed.
export async function animationDelaysMs(mimeType: string, bytes: Buffer): Promise<number[] | undefined> {
  const mime = mimeType.toLowerCase()
  if (bytes.length > maxImageBytes || (mime !== 'image/webp' && mime !== 'image/gif')) return undefined
  const signal = AbortSignal.timeout(metadataTimeoutMs)
  try {
    const cycle = mime === 'image/webp' ? await parseWebp(bytes, signal) : await parseGif(bytes, signal)
    if (!cycle || cycle.count < 2 || cycle.count > maxAnimationFrames || cycle.duration > maxDurationMs) return undefined
    return cycle.frames.map(frame => frame.duration)
  } catch {
    // WHY: Optional metadata must not prevent uploading or previewing a file.
    return undefined
  }
}
