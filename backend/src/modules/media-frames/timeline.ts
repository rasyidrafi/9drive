/** Display time units may be ticks, seconds or milliseconds, but must agree. */
export interface DisplayTime { start: number; duration: number }

export const maxSamples = 8
export const previewEdge = 384
export const maxAnimationFrames = 240
export const maxDecodedPixels = 160_000_000
export const maxImageBytes = 16 * 1024 * 1024

/** Select indices, not independent rectangles. Callers must composite all
 * intervening deltas before emitting the selected display canvases. */
export function planTimeline(frames: readonly DisplayTime[], duration: number, limit: number): number[] {
  const count = Math.min(limit, frames.length)
  if (count <= 0) return []
  const indices = new Set([0])
  const last = frames[count - 1]
  const end = last.start + last.duration
  function sample(time: number) {
    if (time >= end || indices.size >= maxSamples) return
    // Presentation boundaries may not be exactly representable (e.g. 1/10240).
    const epsilon = Number.EPSILON * Math.max(1, Math.abs(time)) * 4
    let index = 0
    while (index + 1 < count && frames[index + 1].start <= time + epsilon) index++
    indices.add(index)
  }
  for (const fraction of [0.1, 0.3, 0.5, 0.7, 0.9]) sample(duration * fraction)
  if (end < duration) {
    for (const fraction of [0.5, 0.25, 0.75, 0.9, 0.1, 0.6, 0.4]) sample(end * fraction)
  }
  // A useful, very short last frame may follow a long empty opening.
  if (indices.size === 1 && count > 1) indices.add(count - 1)
  return [...indices].sort((a, b) => a - b)
}
