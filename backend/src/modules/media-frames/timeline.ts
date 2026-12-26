// DESIGN: Start, frame duration and presentation duration share the same unit.
export type DisplayTime = {
  start: number
  duration: number
}

export const maxSamples = 8
export const previewEdge = 384
export const maxAnimationFrames = 240
export const maxDecodedPixels = 160_000_000
const BYTES_PER_MIB = 1_048_576
const MAX_IMAGE_MIB = 16
export const maxImageBytes = MAX_IMAGE_MIB * BYTES_PER_MIB

const PRESENTATION_WINDOWS = 5
const REACHABLE_POSITIONS = {
  midpoint: 0.5,
  firstQuartile: 0.25,
  thirdQuartile: 0.75,
  late: 0.9,
  early: 0.1,
  afterMidpoint: 0.6,
  beforeMidpoint: 0.4,
}
const BOUNDARY_TOLERANCE_ULPS = 4

// DESIGN: Callers composite intervening deltas before emitting selected canvases.
export function planTimeline({
  frames,
  duration,
  limit,
}: {
  frames: readonly DisplayTime[]
  duration: number
  limit: number
}): number[] {
  const count = Math.min(limit, frames.length)
  if (count <= 0) return []
  const indices = new Set([0])
  const last = frames[count - 1]
  const end = last.start + last.duration
  function sample(time: number) {
    if (time >= end || indices.size >= maxSamples) return
    // WHY: Presentation boundaries may not be exactly representable (e.g. 1/10240).
    const epsilon = Number.EPSILON * Math.max(1, Math.abs(time)) * BOUNDARY_TOLERANCE_ULPS
    let index = 0
    while (index + 1 < count && frames[index + 1].start <= time + epsilon) index++
    indices.add(index)
  }
  for (let window = 0; window < PRESENTATION_WINDOWS; window++) {
    sample(duration * ((2 * window + 1) / (2 * PRESENTATION_WINDOWS)))
  }
  if (end < duration) {
    for (const fraction of Object.values(REACHABLE_POSITIONS)) sample(end * fraction)
  }
  // WHY: A useful, very short last frame may follow a long empty opening.
  if (indices.size === 1 && count > 1) indices.add(count - 1)
  return [...indices].sort((left, right) => left - right)
}
