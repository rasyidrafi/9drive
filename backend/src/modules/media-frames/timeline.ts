// DESIGN: Start, frame duration and presentation duration share the same unit.
import { invalid } from './animation-guards.js'

export type DisplayTime = {
  start: number
  duration: number
}

export const maxSamples = 8
export const previewEdge = 384
export { maxAnimationFrames, maxImageBytes } from './limits.js'
export const maxDecodedPixels = 160_000_000
// WHY: Adaptive face sampling composites sequentially to full coverage;
// WHY: it needs a larger decode budget than posters and manual frames.
export const adaptiveFaceMaxDecodedPixels = 960_000_000

export const adaptiveFaceMaxCandidates = 16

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

export function planAdaptiveTargets({ frames }: {
  frames: readonly DisplayTime[]
}): { anchors: number[]; duration: number } {
  const count = frames.length
  if (count === 0) return { anchors: [], duration: 0 }

  const last = frames.at(-1)
  if (!last || !Number.isFinite(last.start) || !Number.isFinite(last.duration) || last.duration <= 0) {
    return { anchors: [], duration: 0 }
  }
  const duration = last.start + last.duration
  if (!Number.isFinite(duration) || duration <= 0) return { anchors: [], duration: 0 }
  if (count <= adaptiveFaceMaxCandidates) {
    return { anchors: Array.from({ length: count }, (_unused, index) => index), duration }
  }

  // WHY: Space anchors evenly across the full duration (unit-agnostic: the
  // WHY: DisplayTime unit varies by container) so brief appearances between
  // WHY: sparse percent targets are not missed.
  const step = duration / (adaptiveFaceMaxCandidates - 1)
  const anchors = new Set([0, count - 1])
  for (let time = step; time < duration; time += step) {
    anchors.add(displayAtOrBefore(frames, time))
  }
  return { anchors: [...anchors].sort((left, right) => left - right), duration }
}

function displayAtOrBefore(frames: readonly DisplayTime[], time: number): number {
  let low = 0
  let high = frames.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    const frame = frames.at(middle) ?? invalid()
    if (frame.start > time) high = middle
    else low = middle + 1
  }
  return Math.max(0, low - 1)
}

export function limitAdaptiveTargets(indices: readonly number[], limit: number): number[] {
  const count = Math.min(indices.length, Math.max(0, Math.floor(limit)))
  if (count === 0) return []
  if (count === indices.length) return [...indices]
  if (count === 1) return [indices[0] ?? 0]
  return Array.from({ length: count }, (_unused, index) =>
    indices[Math.round(index * (indices.length - 1) / (count - 1))] ?? 0)
}
