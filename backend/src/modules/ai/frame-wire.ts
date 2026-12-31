import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const TIME_QUARTILES = 4 // DESIGN: Fit ranking measures occupied timeline quartiles.

export const MAX_FACE_FRAME_BYTES = 2_097_152 // DESIGN: 2 MiB maximum per selected WebP.
export const MAX_FACE_BINARY_BYTES = 8_912_896 // DESIGN: 8.5 MiB maximum combined WebP bytes.
export const MAX_ADAPTIVE_FACE_CANDIDATES = 16 // DESIGN: Sixteen candidates require at most 65535 non-empty masks.

export type EncodedFaceCandidate = {
  encoded: Buffer
  timestampMs: number
  index: number
  priority: number
}

export type FitAdaptiveFaceOptions = {
  maxFrames: number
  timelineStartMs: number
  timelineEndMs: number
}

function quartile(timestampMs: number, { start, end }: { start: number; end: number }): number {
  const span = end - start
  return span > 0
    ? Math.min(TIME_QUARTILES - 1, Math.floor((TIME_QUARTILES * (timestampMs - start)) / span))
    : 0
}

function occupiedQuartiles(
  frames: readonly EncodedFaceCandidate[],
  options: FitAdaptiveFaceOptions,
): number {
  const buckets = new Set(
    frames.map(({ timestampMs }) =>
      quartile(timestampMs, { start: options.timelineStartMs, end: options.timelineEndMs }),
    ),
  )
  return buckets.size
}

function span(frames: readonly EncodedFaceCandidate[]): number {
  if (frames.length < 2) return 0
  const times = frames.map(({ timestampMs }) => timestampMs)
  return Math.max(...times) - Math.min(...times)
}

function compareIndices(left: number[], right: number[]): number {
  for (const [index, leftValue] of left.entries()) {
    const rightValue = right.at(index)
    if (rightValue === undefined) return 1
    if (leftValue !== rightValue) return leftValue - rightValue
  }
  return left.length - right.length
}

function priorityOrder(frames: EncodedFaceCandidate[]): number[] {
  return frames.map(({ priority }) => priority).sort((left, right) => left - right)
}

type FitComparison = {
  candidate: EncodedFaceCandidate[]
  current: EncodedFaceCandidate[] | undefined
  options: FitAdaptiveFaceOptions
}

function isBetterFit({ candidate, current, options }: FitComparison): boolean {
  if (!current) return true
  if (candidate.length !== current.length) return candidate.length > current.length
  const candidateQuartiles = occupiedQuartiles(candidate, options)
  const currentQuartiles = occupiedQuartiles(current, options)
  if (candidateQuartiles !== currentQuartiles) return candidateQuartiles > currentQuartiles
  const candidateSpan = span(candidate)
  const currentSpan = span(current)
  if (candidateSpan !== currentSpan) return candidateSpan > currentSpan
  const priorityComparison = compareIndices(priorityOrder(candidate), priorityOrder(current))
  if (priorityComparison !== 0) return priorityComparison < 0
  const ordinalComparison = compareIndices(
    candidate.map(({ index }) => index).sort((left, right) => left - right),
    current.map(({ index }) => index).sort((left, right) => left - right),
  )
  return ordinalComparison < 0
}

export function withinBudgets(frames: readonly { encoded: Buffer }[]): boolean {
  if (frames.some(({ encoded }) => encoded.length > MAX_FACE_FRAME_BYTES)) return false
  const binaryBytes = frames.reduce((total, frame) => total + frame.encoded.length, 0)
  return binaryBytes <= MAX_FACE_BINARY_BYTES
}

function subsetForMask({
  candidates,
  mask,
  maxFrames,
}: {
  candidates: readonly EncodedFaceCandidate[]
  mask: number
  maxFrames: number
}): EncodedFaceCandidate[] | undefined {
  const subset: EncodedFaceCandidate[] = []
  for (const [index, candidate] of candidates.entries()) {
    if ((mask & (1 << index)) === 0) continue
    subset.push(candidate)
    if (subset.length > maxFrames) return undefined
  }
  return subset
}

function bestBudgetFit(
  candidates: readonly EncodedFaceCandidate[],
  options: FitAdaptiveFaceOptions,
): EncodedFaceCandidate[] | undefined {
  let best: EncodedFaceCandidate[] | undefined
  const combinations = 2 ** candidates.length
  for (let mask = 1; mask < combinations; mask++) {
    const subset = subsetForMask({ candidates, mask, maxFrames: options.maxFrames })
    if (
      subset &&
      withinBudgets(subset) &&
      isBetterFit({ candidate: subset, current: best, options })
    ) {
      best = subset
    }
  }
  return best
}

function chronological(frames: readonly EncodedFaceCandidate[]): EncodedFaceCandidate[] {
  return [...frames].sort(
    (left, right) => left.timestampMs - right.timestampMs || left.index - right.index,
  )
}

export function fitAdaptiveFaceCandidates(
  candidates: readonly EncodedFaceCandidate[],
  options: FitAdaptiveFaceOptions,
): EncodedFaceCandidate[] {
  if (candidates.length > MAX_ADAPTIVE_FACE_CANDIDATES) {
    throw new Error('Too many adaptive face candidates.')
  }
  if (
    !Number.isInteger(options.maxFrames) ||
    options.maxFrames < 1 ||
    options.maxFrames > MAX_ADAPTIVE_FACE_CANDIDATES
  ) {
    throw new Error('Invalid adaptive face frame limit.')
  }

  const preferred = candidates.slice(0, options.maxFrames)
  if (preferred.length > 0 && withinBudgets(preferred)) return chronological(preferred)

  const best = bestBudgetFit(candidates, options)

  if (!best) {
    throw new HttpError(
      HTTP.CONTENT_TOO_LARGE,
      'THUMBNAIL_TOO_LARGE',
      'Image exceeds the thumbnail size limit.',
    )
  }
  return chronological(best)
}
