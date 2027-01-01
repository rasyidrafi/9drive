import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import type { FaceDescriptor } from '../media-frames/face-events.js'
import type { FaceSamplingMode } from '../media-frames/types.js'
import {
  createEventViewRelations,
  resolveEventLinks,
  resolveFaceSamplingMode,
  type EventLink,
  type EventViewRelations,
} from './frame-face-selection.js'

const TIME_QUARTILES = 4 // DESIGN: Fit ranking measures occupied timeline quartiles.

export const MAX_FACE_FRAME_BYTES = 2_097_152 // DESIGN: 2 MiB maximum per selected WebP.
export const MAX_FACE_BINARY_BYTES = 8_912_896 // DESIGN: 8.5 MiB maximum combined WebP bytes.
export const MAX_ADAPTIVE_FACE_CANDIDATES = 12 // DESIGN: Twelve candidates require at most 4095 non-empty masks.

const ABORT_CHECK_MASK = 0x3f
const DEFAULT_EVENT_UTILITY = 0.5
const EVENT_UTILITY_SCALE = 1_000_000
const EVENT_ABA_PRIORITY_BONUS = 1
const BIT_INDEX_OFFSET = 31

export type EncodedFaceCandidate = {
  encoded: Buffer
  timestampMs: number
  index: number
  priority: number
  ordinal?: number
  segmentId?: number
  eventId?: number | null
  stateId?: number | null
  importance?: number
  quality?: number
  allocationScore?: number
  fallbackPriority?: number
  aba?: boolean
  matchedEventId?: number | null
  matchedStateId?: number | null
  matchedTimestampMs?: number | null
  matchedOrdinal?: number | null
  interveningEventId?: number | null
  interveningStateId?: number | null
  matchedCandidateIndex?: number | null
  witnessCandidateIndex?: number | null
  descriptor?: FaceDescriptor
}

export type EventFitDiagnostics = Readonly<{
  pairComparisons: number
  subsetsEvaluated: number
  fastPath: boolean
}>

export type FitAdaptiveFaceOptions = {
  maxFrames: number
  timelineStartMs: number
  timelineEndMs: number
  faceSampling?: FaceSamplingMode
  signal?: AbortSignal
  onEventFitDiagnostics?: (diagnostics: EventFitDiagnostics) => void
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
    if (options.signal !== undefined && (mask & ABORT_CHECK_MASK) === 0)
      options.signal.throwIfAborted()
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

function candidateOrdinal(candidate: EncodedFaceCandidate): number {
  return candidate.ordinal ?? candidate.index
}

function eventContentUtility(candidate: EncodedFaceCandidate): number {
  if (typeof candidate.allocationScore === 'number' && Number.isFinite(candidate.allocationScore))
    return candidate.allocationScore
  if (typeof candidate.importance === 'number' && Number.isFinite(candidate.importance))
    return candidate.importance
  if (typeof candidate.quality === 'number' && Number.isFinite(candidate.quality))
    return candidate.quality
  if (typeof candidate.fallbackPriority === 'number' && Number.isFinite(candidate.fallbackPriority)) {
    // WHY: Strip the additive ABA bonus so repeat views never outrank distinct content.
    const abaBonus = candidate.aba === true ? EVENT_ABA_PRIORITY_BONUS : 0
    return Math.max(0, candidate.fallbackPriority - abaBonus)
  }
  return DEFAULT_EVENT_UTILITY
}

function countBits(mask: number): number {
  let value = mask
  let count = 0
  while (value !== 0) {
    value &= value - 1
    count += 1
  }
  return count
}

function compareCandidateChronology(
  left: EncodedFaceCandidate,
  right: EncodedFaceCandidate,
): number {
  return (
    left.timestampMs - right.timestampMs ||
    candidateOrdinal(left) - candidateOrdinal(right) ||
    left.index - right.index
  )
}

function chronologicalEvent(frames: readonly EncodedFaceCandidate[]): EncodedFaceCandidate[] {
  return [...frames].sort(compareCandidateChronology)
}

function assignSegmentBits(candidates: readonly EncodedFaceCandidate[]): number[] {
  const bitsByValue = new Map<number, number>()
  return candidates.map((candidate) => {
    const value = candidate.segmentId ?? 0
    const existing = bitsByValue.get(value)
    if (existing !== undefined) return existing
    const bit = 1 << bitsByValue.size
    bitsByValue.set(value, bit)
    return bit
  })
}

function assignViewBits(
  candidates: readonly EncodedFaceCandidate[],
  relations: EventViewRelations<EncodedFaceCandidate>,
): number[] {
  const groups: Array<{ candidate: EncodedFaceCandidate; bit: number }> = []
  return candidates.map((candidate) => {
    const match = groups.find((group) => relations.sameView(group.candidate, candidate))
    if (match !== undefined) return match.bit
    const bit = 1 << groups.length
    groups.push({ candidate, bit })
    return bit
  })
}

function isAllowedEventViewPair({
  first,
  second,
  links,
}: {
  first: EncodedFaceCandidate
  second: EncodedFaceCandidate
  links: ReadonlyMap<EncodedFaceCandidate, EventLink<EncodedFaceCandidate>>
}): boolean {
  const firstLink = links.get(first)
  const secondLink = links.get(second)
  return (
    (firstLink?.genuineAba === true && firstLink.matched === second) ||
    (secondLink?.genuineAba === true && secondLink.matched === first)
  )
}

function candidateConflictBits({
  candidates,
  links,
  relations,
}: {
  candidates: readonly EncodedFaceCandidate[]
  links: ReadonlyMap<EncodedFaceCandidate, EventLink<EncodedFaceCandidate>>
  relations: EventViewRelations<EncodedFaceCandidate>
}): number[] {
  const conflicts = candidates.map(() => 0)
  for (let left = 0; left < candidates.length; left++) {
    const first = candidates.at(left)
    if (first === undefined) continue
    for (let right = left + 1; right < candidates.length; right++) {
      const second = candidates.at(right)
      if (second === undefined) continue
      if (!relations.sameView(first, second)) continue
      if (isAllowedEventViewPair({ first, second, links })) continue
      conflicts.fill((conflicts.at(left) ?? 0) | (1 << right), left, left + 1)
      conflicts.fill((conflicts.at(right) ?? 0) | (1 << left), right, right + 1)
    }
  }
  return conflicts
}

function candidateRequiredBits({
  candidates,
  links,
}: {
  candidates: readonly EncodedFaceCandidate[]
  links: ReadonlyMap<EncodedFaceCandidate, EventLink<EncodedFaceCandidate>>
}): number[] {
  const positions = new Map<EncodedFaceCandidate, number>()
  candidates.forEach((candidate, index) => positions.set(candidate, index))
  return candidates.map((candidate) => {
    const link = links.get(candidate)
    if (link?.genuineAba !== true || link.matched === null || link.witness === null) return 0
    const matched = positions.get(link.matched)
    const witness = positions.get(link.witness)
    if (matched === undefined || witness === undefined) return 0
    return (1 << matched) | (1 << witness)
  })
}

type EventFitBits = Readonly<{
  frameBytes: readonly number[]
  frameUtilities: readonly number[]
  segmentBits: readonly number[]
  viewBits: readonly number[]
  quartileBits: readonly number[]
  requiredBits: readonly number[]
  conflictBits: readonly number[]
  oversizedBits: number
}>

function buildEventFitBits({
  candidates,
  links,
  relations,
  options,
}: {
  candidates: readonly EncodedFaceCandidate[]
  links: ReadonlyMap<EncodedFaceCandidate, EventLink<EncodedFaceCandidate>>
  relations: EventViewRelations<EncodedFaceCandidate>
  options: FitAdaptiveFaceOptions
}): EventFitBits {
  let oversizedBits = 0
  for (const [index, candidate] of candidates.entries()) {
    if (candidate.encoded.length > MAX_FACE_FRAME_BYTES) oversizedBits |= 1 << index
  }
  return {
    frameBytes: candidates.map((candidate) => candidate.encoded.length),
    frameUtilities: candidates.map(eventContentUtility),
    segmentBits: assignSegmentBits(candidates),
    viewBits: assignViewBits(candidates, relations),
    quartileBits: candidates.map(
      (candidate) =>
        1 <<
        quartile(candidate.timestampMs, {
          start: options.timelineStartMs,
          end: options.timelineEndMs,
        }),
    ),
    requiredBits: candidateRequiredBits({ candidates, links }),
    conflictBits: candidateConflictBits({ candidates, links, relations }),
    oversizedBits,
  }
}

type EventFitTables = Readonly<{
  counts: Uint8Array
  bytes: Uint32Array
  segments: Uint16Array
  views: Uint16Array
  quartiles: Uint16Array
  required: Uint16Array
  conflicts: Uint16Array
  utilities: Float64Array
  minTimes: Float64Array
  maxTimes: Float64Array
  oversizedBits: number
}>

type NumericTable =
  | Uint8Array
  | Uint16Array
  | Uint32Array
  | Float64Array
  | readonly number[]

function readNumericAt(table: NumericTable, index: number): number {
  return table.at(index) ?? 0
}

function combineBitTable({
  table,
  rest,
  bits,
}: {
  table: Uint16Array
  rest: number
  bits: number
}): number {
  return readNumericAt(table, rest) | bits
}

function assignEventTableEntry({
  tables,
  bits,
  mask,
  index,
  rest,
  timestamp,
}: {
  tables: EventFitTables
  bits: EventFitBits
  mask: number
  index: number
  rest: number
  timestamp: number
}): void {
  tables.counts.fill(readNumericAt(tables.counts, rest) + 1, mask, mask + 1)
  tables.bytes.fill(
    readNumericAt(tables.bytes, rest) + readNumericAt(bits.frameBytes, index),
    mask,
    mask + 1,
  )
  tables.segments.fill(
    combineBitTable({
      table: tables.segments,
      rest,
      bits: readNumericAt(bits.segmentBits, index),
    }),
    mask,
    mask + 1,
  )
  tables.views.fill(
    combineBitTable({
      table: tables.views,
      rest,
      bits: readNumericAt(bits.viewBits, index),
    }),
    mask,
    mask + 1,
  )
  tables.quartiles.fill(
    combineBitTable({
      table: tables.quartiles,
      rest,
      bits: readNumericAt(bits.quartileBits, index),
    }),
    mask,
    mask + 1,
  )
  tables.required.fill(
    combineBitTable({
      table: tables.required,
      rest,
      bits: readNumericAt(bits.requiredBits, index),
    }),
    mask,
    mask + 1,
  )
  tables.conflicts.fill(
    combineBitTable({
      table: tables.conflicts,
      rest,
      bits: readNumericAt(bits.conflictBits, index),
    }),
    mask,
    mask + 1,
  )
  tables.utilities.fill(
    readNumericAt(tables.utilities, rest) + readNumericAt(bits.frameUtilities, index),
    mask,
    mask + 1,
  )
  tables.minTimes.fill(
    rest === 0 ? timestamp : Math.min(readNumericAt(tables.minTimes, rest), timestamp),
    mask,
    mask + 1,
  )
  tables.maxTimes.fill(
    rest === 0 ? timestamp : Math.max(readNumericAt(tables.maxTimes, rest), timestamp),
    mask,
    mask + 1,
  )
}

function buildEventFitTables({
  candidates,
  links,
  relations,
  options,
}: {
  candidates: readonly EncodedFaceCandidate[]
  links: ReadonlyMap<EncodedFaceCandidate, EventLink<EncodedFaceCandidate>>
  relations: EventViewRelations<EncodedFaceCandidate>
  options: FitAdaptiveFaceOptions
}): { tables: EventFitTables; bits: EventFitBits } {
  const bits = buildEventFitBits({ candidates, links, relations, options })
  const combinations = 1 << candidates.length
  const tables: EventFitTables = {
    counts: new Uint8Array(combinations),
    bytes: new Uint32Array(combinations),
    segments: new Uint16Array(combinations),
    views: new Uint16Array(combinations),
    quartiles: new Uint16Array(combinations),
    required: new Uint16Array(combinations),
    conflicts: new Uint16Array(combinations),
    utilities: new Float64Array(combinations),
    minTimes: new Float64Array(combinations),
    maxTimes: new Float64Array(combinations),
    oversizedBits: bits.oversizedBits,
  }
  for (let mask = 1; mask < combinations; mask++) {
    const bit = mask & -mask
    const index = BIT_INDEX_OFFSET - Math.clz32(bit)
    const rest = mask ^ bit
    const timestamp = candidates.at(index)?.timestampMs
    if (timestamp === undefined) continue
    assignEventTableEntry({ tables, bits, mask, index, rest, timestamp })
  }
  return { tables, bits }
}

function isEventSubsetValid({
  mask,
  tables,
  options,
}: {
  mask: number
  tables: EventFitTables
  options: FitAdaptiveFaceOptions
}): boolean {
  if ((tables.counts.at(mask) ?? 0) > options.maxFrames) return false
  if ((mask & tables.oversizedBits) !== 0) return false
  if ((tables.bytes.at(mask) ?? 0) > MAX_FACE_BINARY_BYTES) return false
  const required = tables.required.at(mask) ?? 0
  if ((mask & required) !== required) return false
  const conflicts = tables.conflicts.at(mask) ?? 0
  return (mask & conflicts) === 0
}

type EventSubsetMetrics = Readonly<{
  segments: number
  views: number
  utility: number
  quartiles: number
  span: number
  count: number
}>

function eventSubsetMetrics(mask: number, tables: EventFitTables): EventSubsetMetrics {
  const minTime = tables.minTimes.at(mask) ?? 0
  const maxTime = tables.maxTimes.at(mask) ?? 0
  return {
    segments: countBits(tables.segments.at(mask) ?? 0),
    views: countBits(tables.views.at(mask) ?? 0),
    utility: Math.round((tables.utilities.at(mask) ?? 0) * EVENT_UTILITY_SCALE),
    quartiles: countBits(tables.quartiles.at(mask) ?? 0),
    span: maxTime - minTime,
    count: tables.counts.at(mask) ?? 0,
  }
}

function compareEventSubsetMetrics(
  candidate: EventSubsetMetrics,
  current: EventSubsetMetrics,
): number {
  const candidateOrder = [
    candidate.segments,
    candidate.views,
    candidate.utility,
    candidate.quartiles,
    candidate.span,
    candidate.count,
  ]
  const currentOrder = [
    current.segments,
    current.views,
    current.utility,
    current.quartiles,
    current.span,
    current.count,
  ]
  for (const [position, value] of candidateOrder.entries()) {
    const other = currentOrder.at(position)
    if (other === undefined) break
    if (value !== other) return value - other
  }
  return 0
}

function orderedEventSubset(
  mask: number,
  candidates: readonly EncodedFaceCandidate[],
): EncodedFaceCandidate[] {
  const selected: EncodedFaceCandidate[] = []
  for (let index = 0; index < candidates.length; index++) {
    if ((mask & (1 << index)) === 0) continue
    const candidate = candidates.at(index)
    if (candidate !== undefined) selected.push(candidate)
  }
  return selected.sort(compareCandidateChronology)
}

function compareEventSubsetChronology({
  candidateMask,
  currentMask,
  candidates,
}: {
  candidateMask: number
  currentMask: number
  candidates: readonly EncodedFaceCandidate[]
}): number {
  const candidate = orderedEventSubset(candidateMask, candidates)
  const current = orderedEventSubset(currentMask, candidates)
  for (let index = 0; index < Math.min(candidate.length, current.length); index++) {
    const left = candidate.at(index)
    const right = current.at(index)
    if (left === undefined || right === undefined) break
    const difference = compareCandidateChronology(left, right)
    if (difference !== 0) return difference
  }
  return candidate.length - current.length
}

function isBetterEventSubset({
  candidateMask,
  currentMask,
  tables,
  candidates,
}: {
  candidateMask: number
  currentMask: number
  tables: EventFitTables
  candidates: readonly EncodedFaceCandidate[]
}): boolean {
  const comparison = compareEventSubsetMetrics(
    eventSubsetMetrics(candidateMask, tables),
    eventSubsetMetrics(currentMask, tables),
  )
  if (comparison !== 0) return comparison > 0
  return (
    compareEventSubsetChronology({ candidateMask, currentMask, candidates }) < 0
  )
}

function maskToCandidates(
  mask: number,
  candidates: readonly EncodedFaceCandidate[],
): EncodedFaceCandidate[] {
  const selected: EncodedFaceCandidate[] = []
  for (let index = 0; index < candidates.length; index++) {
    if ((mask & (1 << index)) === 0) continue
    const candidate = candidates.at(index)
    if (candidate !== undefined) selected.push(candidate)
  }
  return selected
}

function reportEventFitDiagnostics({
  options,
  pairComparisons,
  subsetsEvaluated,
  fastPath,
}: {
  options: FitAdaptiveFaceOptions
  pairComparisons: number
  subsetsEvaluated: number
  fastPath: boolean
}): void {
  options.onEventFitDiagnostics?.(
    Object.freeze({ pairComparisons, subsetsEvaluated, fastPath }),
  )
}

function searchEventSubsets({
  candidates,
  tables,
  options,
}: {
  candidates: readonly EncodedFaceCandidate[]
  tables: EventFitTables
  options: FitAdaptiveFaceOptions
}): { bestMask: number; subsetsEvaluated: number } {
  const fullMask = (1 << candidates.length) - 1
  let bestMask = 0
  let subsetsEvaluated = 0
  for (let mask = 1; mask <= fullMask; mask++) {
    options.signal?.throwIfAborted()
    subsetsEvaluated += 1
    if (!isEventSubsetValid({ mask, tables, options })) continue
    if (
      bestMask === 0 ||
      isBetterEventSubset({
        candidateMask: mask,
        currentMask: bestMask,
        tables,
        candidates,
      })
    )
      bestMask = mask
  }
  return { bestMask, subsetsEvaluated }
}

function fitEventFaceCandidates(
  candidates: readonly EncodedFaceCandidate[],
  options: FitAdaptiveFaceOptions,
): EncodedFaceCandidate[] {
  options.signal?.throwIfAborted()
  const relations = createEventViewRelations(candidates)
  const links = resolveEventLinks(candidates, relations)
  const { tables } = buildEventFitTables({ candidates, links, relations, options })
  const fullMask = (1 << candidates.length) - 1
  if (fullMask > 0 && isEventSubsetValid({ mask: fullMask, tables, options })) {
    reportEventFitDiagnostics({
      options,
      pairComparisons: relations.pairComparisons,
      subsetsEvaluated: 0,
      fastPath: true,
    })
    return chronologicalEvent(candidates)
  }
  const { bestMask, subsetsEvaluated } = searchEventSubsets({ candidates, tables, options })
  reportEventFitDiagnostics({
    options,
    pairComparisons: relations.pairComparisons,
    subsetsEvaluated,
    fastPath: false,
  })
  if (bestMask === 0) {
    throw new HttpError(
      HTTP.CONTENT_TOO_LARGE,
      'THUMBNAIL_TOO_LARGE',
      'Image exceeds the thumbnail size limit.',
    )
  }
  return chronologicalEvent(maskToCandidates(bestMask, candidates))
}

function validateFitRequest(
  candidates: readonly EncodedFaceCandidate[],
  options: FitAdaptiveFaceOptions,
): void {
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
}

export function fitAdaptiveFaceCandidates(
  candidates: readonly EncodedFaceCandidate[],
  options: FitAdaptiveFaceOptions,
): EncodedFaceCandidate[] {
  validateFitRequest(candidates, options)
  options.signal?.throwIfAborted()
  if (resolveFaceSamplingMode(options.faceSampling) !== undefined)
    return fitEventFaceCandidates(candidates, options)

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
