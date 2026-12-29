type Interval = { start: bigint; duration: bigint }
type Timing = { scale: bigint; ticks: bigint }
const maxJitterDivisor = 4000n
const onePercent = 100n
const zero = 0n

function distance(left: bigint, right: bigint) {
  return left > right ? left - right : right - left
}

function allowedJitter({ scale, ticks }: Timing, count: bigint) {
  const timeLimit = scale / maxJitterDivisor
  const frameLimit = ticks / (count * onePercent)
  return timeLimit < frameLimit ? timeLimit : frameLimit
}

function matchesCadence(sorted: Interval[], { first, ticks, tolerance }: { first: bigint; ticks: bigint; tolerance: bigint }) {
  const count = BigInt(sorted.length)
  for (const [index, frame] of sorted.entries()) {
    const next = sorted.at(index + 1)?.start ?? first + ticks
    const spacing = next - frame.start
    if (spacing <= zero || distance(spacing, frame.duration) > tolerance ||
      distance(spacing * count, ticks) > tolerance * count ||
      distance((frame.start - first) * count, BigInt(index) * ticks) > tolerance * count) return false
  }
  return true
}

function presentationExtent(sorted: Interval[], first: bigint) {
  let cursor = first
  let exact = true
  for (const interval of sorted) {
    if (interval.duration <= zero) return undefined
    if (cursor !== interval.start) exact = false
    cursor += interval.duration
  }
  return { exact, ticks: cursor - first }
}

// WHY: A reordered sample's decode duration can differ slightly from its display duration.
// WHY: Retain every PTS. Bound local differences, endpoint error and cumulative drift independently.
export function presentationJitter(sorted: Interval[], timing: Timing): bigint | undefined {
  const first = sorted.at(0)?.start
  if (first === undefined || first < zero || timing.scale <= zero) return undefined
  const extent = presentationExtent(sorted, first)
  if (extent?.ticks !== timing.ticks) return undefined
  if (extent.exact) return zero
  const tolerance = allowedJitter(timing, BigInt(sorted.length))
  if (tolerance <= zero || !matchesCadence(sorted, { first, ticks: timing.ticks, tolerance })) return undefined
  return tolerance
}
