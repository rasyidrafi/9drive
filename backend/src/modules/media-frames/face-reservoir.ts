// DESIGN: Bounded reservoir for detailed face candidates (max 12 retained plus
// DESIGN: one transactional scratch admission). Admission is decided before
// DESIGN: rendering; commit becomes visible only after a successful capture.
// DESIGN: Online admission and final allocation share one bounded allocator.

import {
  areFaceDescriptorsSimilar,
  compareFaceDescriptors,
  FACE_DESCRIPTOR_VERSION,
  FACE_EVENT_THRESHOLDS,
  FACE_MAX_RETAINED,
  faceDescriptorDistance,
  type FaceDescriptor,
  type FaceEventKind,
  type FaceRetainedReference,
} from './face-events.js'

export const FACE_ALLOCATION_WEIGHTS = Object.freeze({
  importance: 0.35,
  novelty: 0.3,
  quality: 0.2,
  uncoveredSpan: 0.15,
})

const FACE_DEFAULT_IMPORTANCE = 0.5
const FACE_DEFAULT_SEGMENT_ID = 0
const FACE_QUALITY_UPGRADE_MARGIN = 0.02
const FACE_REPLACEMENT_MARGIN = 0.005
const FACE_MIN_ALLOCATION_SCORE = 0.01
const FACE_MIN_NOVELTY = 0.0001
const FACE_ROUNDING = 1_000_000
const FACE_FALLBACK_SEGMENT_BONUS = 0.1
const FACE_FALLBACK_ABA_BONUS = 1
const FACE_VALID_QUALITY_MIN = 0
const FACE_VALID_QUALITY_MAX = 1
export const FACE_MAX_COMMITTED_PAIR_ENTRIES =
  (FACE_MAX_RETAINED * (FACE_MAX_RETAINED - 1)) / 2

export type FaceCandidateProposal = Readonly<{
  id: string
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  importance?: number
  quality?: number
  segmentId?: number
  stateId?: number | null
  previousStateId?: number | null
  eventId?: number | null
  eventKind?: FaceEventKind | null
  aba?: boolean
  matchedEventId?: number | null
  matchedStateId?: number | null
  matchedTimestampMs?: number | null
  matchedOrdinal?: number | null
  interveningEventId?: number | null
  interveningStateId?: number | null
  replacesEventId?: number | null
}>

type NormalizedFaceCandidate = {
  id: string
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  importance: number
  quality: number
  segmentId: number
  stateId: number | null
  previousStateId: number | null
  eventId: number | null
  eventKind: FaceEventKind | null
  aba: boolean
  matchedEventId: number | null
  matchedStateId: number | null
  matchedTimestampMs: number | null
  matchedOrdinal: number | null
  interveningEventId: number | null
  interveningStateId: number | null
  replacesEventId: number | null
}

export type FaceRetainedCandidate<T = unknown> = Readonly<
  NormalizedFaceCandidate & {
    slot: number
    payload: T
    admissionScore: number
    admissionReason: string
  }
>

export type FaceAllocatableCandidate<T = unknown> = FaceCandidateProposal & {
  payload?: T
  slot?: number | null
}

export type FaceAllocationCandidate<T = unknown> = Readonly<
  NormalizedFaceCandidate & {
    payload?: T
    slot: number | null
    novelty: number
    uncoveredSpan: number
    allocationScore: number
    fallbackPriority: number
    fallbackRank: number
    allocationReason: 'seed' | 'segment' | 'greedy'
    segmentProtected: boolean
  }
>

export type FaceAdmissionDecision = Readonly<{
  action: 'skip' | 'retain' | 'replace'
  promote: boolean
  token: string | null
  slot: number | null
  evicts: string | null
  reason: string
  score: number
  novelty: number
  uncoveredSpan: number
  quality: number
  importance: number
}>

export type FaceReservoirOptions = Readonly<{
  limit?: number
  resolveSegment?: (eventId: number) => number
}>

export type FaceReservoirStats = Readonly<{
  retainedCount: number
  capacity: number
  scratchInUse: boolean
  pendingToken: string | null
  admissionCount: number
  committedCount: number
  skippedCount: number
  evictedCount: number
  abortedCount: number
  observedStartMs: number | null
  observedEndMs: number | null
  pairComparisons: number
  committedPairEntries: number
}>

type PendingAdmission = {
  token: string
  slot: number
  normalized: NormalizedFaceCandidate
  decision: FaceAdmissionDecision
}

type PairMetrics = {
  similar: boolean
  distance: number
}

export type FaceComparisonCache = Map<string, PairMetrics>

type PairSource = { id: string; descriptor: FaceDescriptor }

type PairCache = {
  resolve: (input: {
    left: PairSource
    right: PairSource
    compute: () => PairMetrics
  }) => PairMetrics
}

type CommittedPairCache = {
  size: () => number
  get: (input: { left: FaceDescriptor; right: FaceDescriptor }) => PairMetrics | undefined
  set: (input: {
    left: FaceDescriptor
    right: FaceDescriptor
    metrics: PairMetrics
  }) => void
  invalidate: (descriptor: FaceDescriptor) => void
  retainOnly: (descriptors: ReadonlySet<FaceDescriptor>) => void
}

const FACE_IDENTICAL_PAIR_METRICS: PairMetrics = Object.freeze({
  similar: true,
  distance: 0,
})

function sameGridDimensions(left: FaceDescriptor, right: FaceDescriptor): boolean {
  return left.lumaWidth === right.lumaWidth && left.lumaHeight === right.lumaHeight
}

function createIdPairCache(entries: FaceComparisonCache): PairCache {
  return {
    resolve: ({ left, right, compute }) => {
      const key = pairCacheKey({ left, right })
      const cached = entries.get(key)
      if (cached) return cached
      const metrics = compute()
      entries.set(key, metrics)
      return metrics
    },
  }
}

// DESIGN: Committed pairs are keyed by immutable descriptor identity, never by
// DESIGN: reusable candidate ids. The bound is C(12, 2) live retained pairs.
// DESIGN: Mixed-grid pairs are directional and stay in per-admission caches.
function createCommittedPairCache(capacity: number): CommittedPairCache {
  const entries = new Map<FaceDescriptor, Map<FaceDescriptor, PairMetrics>>()
  let entryCount = 0
  const get = ({ left, right }: { left: FaceDescriptor; right: FaceDescriptor }) => {
    const direct = entries.get(left)?.get(right)
    if (direct) return direct
    if (!sameGridDimensions(left, right)) return undefined
    return entries.get(right)?.get(left)
  }
  const evictOldest = () => {
    const oldest = entries.entries().next().value
    if (oldest === undefined) return
    const [left, row] = oldest
    entryCount -= row.size
    entries.delete(left)
  }
  const set = ({
    left,
    right,
    metrics,
  }: {
    left: FaceDescriptor
    right: FaceDescriptor
    metrics: PairMetrics
  }) => {
    if (left === right || !sameGridDimensions(left, right) || get({ left, right })) return
    if (entryCount >= capacity) evictOldest()
    let row = entries.get(left)
    if (row === undefined) {
      row = new Map()
      entries.set(left, row)
    }
    row.set(right, metrics)
    entryCount += 1
  }
  const invalidate = (descriptor: FaceDescriptor) => {
    const forward = entries.get(descriptor)
    if (forward !== undefined) {
      entryCount -= forward.size
      entries.delete(descriptor)
    }
    for (const [left, row] of [...entries]) {
      if (row.delete(descriptor)) entryCount -= 1
      if (row.size === 0) entries.delete(left)
    }
  }
  const retainOnly = (descriptors: ReadonlySet<FaceDescriptor>) => {
    for (const [left, row] of [...entries]) {
      if (!descriptors.has(left)) {
        entryCount -= row.size
        entries.delete(left)
        continue
      }
      for (const right of [...row.keys()]) {
        if (!descriptors.has(right)) {
          row.delete(right)
          entryCount -= 1
        }
      }
      if (row.size === 0) entries.delete(left)
    }
  }
  return {
    size: () => entryCount,
    get,
    set,
    invalidate,
    retainOnly,
  }
}

function createAdmissionPairCache({
  committed,
  committedDescriptors,
  onComparison,
}: {
  committed: CommittedPairCache
  committedDescriptors: ReadonlySet<FaceDescriptor>
  onComparison: () => void
}): PairCache {
  const local: FaceComparisonCache = new Map()
  return {
    resolve: ({ left, right, compute }) => {
      const key = pairCacheKey({ left, right })
      const cached = local.get(key)
      if (cached) return cached
      const bothCommitted =
        sameGridDimensions(left.descriptor, right.descriptor) &&
        committedDescriptors.has(left.descriptor) &&
        committedDescriptors.has(right.descriptor)
      if (bothCommitted) {
        const persistent = committed.get({ left: left.descriptor, right: right.descriptor })
        if (persistent) {
          local.set(key, persistent)
          return persistent
        }
      }
      onComparison()
      const metrics = compute()
      local.set(key, metrics)
      if (bothCommitted) {
        committed.set({ left: left.descriptor, right: right.descriptor, metrics })
      }
      return metrics
    },
  }
}

type PoolCandidate<T> = NormalizedFaceCandidate & {
  payload?: T
  slot: number | null
}

type SelectedCandidate<T> = {
  candidate: NormalizedFaceCandidate
  payload?: T
  slot: number | null
  novelty: number
  uncoveredSpan: number
  allocationScore: number
  allocationReason: 'seed' | 'segment' | 'greedy'
  segmentProtected: boolean
}

type PrioritizedCandidate<T> = SelectedCandidate<T> & {
  fallbackPriority: number
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function roundScore(value: number): number {
  return Math.round(value * FACE_ROUNDING) / FACE_ROUNDING
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isFaceDescriptorRecord(value: unknown): value is FaceDescriptor {
  return isRecord(value) && value.version === FACE_DESCRIPTOR_VERSION
}

function isUnitInterval(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= FACE_VALID_QUALITY_MIN &&
    value <= FACE_VALID_QUALITY_MAX
  )
}

function validateCandidateTiming({
  timestampMs,
  ordinal,
}: {
  timestampMs: unknown
  ordinal: unknown
}): void {
  if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs) || timestampMs < 0) {
    throw new RangeError('Face candidate timestampMs must be a non-negative finite number')
  }
  if (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 0) {
    throw new RangeError('Face candidate ordinal must be a non-negative safe integer')
  }
}

function validateOptionalUnit({
  value,
  fallback,
  message,
}: {
  value: unknown
  fallback: number
  message: string
}): void {
  const resolved = value ?? fallback
  if (!isUnitInterval(resolved)) throw new RangeError(message)
}

function validateCandidateScores(proposal: FaceCandidateProposal): void {
  validateOptionalUnit({
    value: proposal.quality,
    fallback: proposal.descriptor.quality,
    message: 'Face candidate quality must be between 0 and 1',
  })
  validateOptionalUnit({
    value: proposal.importance,
    fallback: FACE_DEFAULT_IMPORTANCE,
    message: 'Face candidate importance must be between 0 and 1',
  })
  const segmentId = proposal.segmentId ?? FACE_DEFAULT_SEGMENT_ID
  if (!Number.isSafeInteger(segmentId) || segmentId < 0) {
    throw new RangeError('Face candidate segmentId must be a non-negative safe integer')
  }
}

function validateCandidate(value: unknown): asserts value is FaceCandidateProposal {
  if (!isRecord(value)) throw new TypeError('Face candidate is required')
  if (typeof value.id !== 'string' || value.id.length === 0) {
    throw new TypeError('Face candidate requires a non-empty string id')
  }
  if (!isFaceDescriptorRecord(value.descriptor)) {
    throw new TypeError('Face candidate requires a valid descriptor')
  }
  validateCandidateTiming({
    timestampMs: value.timestampMs,
    ordinal: value.ordinal,
  })
  validateCandidateScores({ ...value, descriptor: value.descriptor } as FaceCandidateProposal)
}

function normalizeCore(candidate: FaceCandidateProposal): {
  id: string
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  importance: number
  quality: number
  segmentId: number
} {
  return {
    id: candidate.id,
    descriptor: candidate.descriptor,
    timestampMs: candidate.timestampMs,
    ordinal: candidate.ordinal,
    importance: roundScore(clampUnit(candidate.importance ?? FACE_DEFAULT_IMPORTANCE)),
    quality: roundScore(clampUnit(candidate.quality ?? candidate.descriptor.quality)),
    segmentId: candidate.segmentId ?? FACE_DEFAULT_SEGMENT_ID,
  }
}

function normalizeIdentity(candidate: FaceCandidateProposal): {
  stateId: number | null
  previousStateId: number | null
  eventId: number | null
  eventKind: FaceEventKind | null
  aba: boolean
  replacesEventId: number | null
} {
  return {
    stateId: candidate.stateId ?? null,
    previousStateId: candidate.previousStateId ?? null,
    eventId: candidate.eventId ?? null,
    eventKind: candidate.eventKind ?? null,
    aba: candidate.aba === true,
    replacesEventId: candidate.replacesEventId ?? null,
  }
}

function normalizeMatch(candidate: FaceCandidateProposal): {
  matchedEventId: number | null
  matchedStateId: number | null
  matchedTimestampMs: number | null
  matchedOrdinal: number | null
  interveningEventId: number | null
  interveningStateId: number | null
} {
  return {
    matchedEventId: candidate.matchedEventId ?? null,
    matchedStateId: candidate.matchedStateId ?? null,
    matchedTimestampMs: candidate.matchedTimestampMs ?? null,
    matchedOrdinal: candidate.matchedOrdinal ?? null,
    interveningEventId: candidate.interveningEventId ?? null,
    interveningStateId: candidate.interveningStateId ?? null,
  }
}

function normalizeCandidate(candidate: FaceCandidateProposal): NormalizedFaceCandidate {
  return {
    ...normalizeCore(candidate),
    ...normalizeIdentity(candidate),
    ...normalizeMatch(candidate),
  }
}

export function scoreFaceCandidate({
  importance,
  novelty,
  quality,
  uncoveredSpan,
}: {
  importance: number
  novelty: number
  quality: number
  uncoveredSpan: number
}): number {
  return roundScore(
    FACE_ALLOCATION_WEIGHTS.importance * clampUnit(importance) +
      FACE_ALLOCATION_WEIGHTS.novelty * clampUnit(novelty) +
      FACE_ALLOCATION_WEIGHTS.quality * clampUnit(quality) +
      FACE_ALLOCATION_WEIGHTS.uncoveredSpan * clampUnit(uncoveredSpan),
  )
}

function pairCacheKey({ left, right }: { left: PairSource; right: PairSource }): string {
  if (!sameGridDimensions(left.descriptor, right.descriptor)) {
    const leftDims = `${left.descriptor.lumaWidth}x${left.descriptor.lumaHeight}`
    const rightDims = `${right.descriptor.lumaWidth}x${right.descriptor.lumaHeight}`
    return `${left.id}\u0000${leftDims}\u0000${right.id}\u0000${rightDims}`
  }
  return left.id <= right.id ? `${left.id}\u0000${right.id}` : `${right.id}\u0000${left.id}`
}

function pairMetrics({
  left,
  right,
  cache,
}: {
  left: PairSource
  right: PairSource
  cache: PairCache
}): PairMetrics {
  if (left.descriptor === right.descriptor) return FACE_IDENTICAL_PAIR_METRICS
  return cache.resolve({
    left,
    right,
    compute: () => ({
      similar: areFaceDescriptorsSimilar({
        left: left.descriptor,
        right: right.descriptor,
        thresholds: FACE_EVENT_THRESHOLDS,
      }),
      distance: faceDescriptorDistance(left.descriptor, right.descriptor),
    }),
  })
}

function descriptorNovelty({
  candidate,
  existing,
  cache,
}: {
  candidate: { id: string; descriptor: FaceDescriptor }
  existing: readonly { id: string; descriptor: FaceDescriptor }[]
  cache: PairCache
}): number {
  if (existing.length === 0) return 1
  let nearest = 1
  for (const other of existing) {
    nearest = Math.min(nearest, pairMetrics({ left: candidate, right: other, cache }).distance)
  }
  return roundScore(clampUnit(nearest))
}

function uncoveredSpanFraction({
  timestampMs,
  selected,
  timeline,
}: {
  timestampMs: number
  selected: readonly { timestampMs: number }[]
  timeline?: { start: number; end: number }
}): number {
  if (selected.length === 0) return 1
  let nearest = Number.POSITIVE_INFINITY
  for (const candidate of selected) {
    nearest = Math.min(nearest, Math.abs(candidate.timestampMs - timestampMs))
  }
  const bounds = timeline ?? timelineBounds(selected)
  const span = bounds.end - bounds.start
  if (span <= 0) return nearest === 0 ? 0 : 1
  return roundScore(clampUnit(nearest / span))
}

function timelineBounds(candidates: readonly { timestampMs: number }[]): {
  start: number
  end: number
} {
  let start = Number.POSITIVE_INFINITY
  let end = Number.NEGATIVE_INFINITY
  for (const candidate of candidates) {
    start = Math.min(start, candidate.timestampMs)
    end = Math.max(end, candidate.timestampMs)
  }
  return { start, end }
}

function compareChronological<T extends { timestampMs: number; ordinal: number; id: string }>(
  left: T,
  right: T,
): number {
  return (
    left.timestampMs - right.timestampMs ||
    left.ordinal - right.ordinal ||
    left.id.localeCompare(right.id)
  )
}

function compareStrongest(
  left: NormalizedFaceCandidate,
  right: NormalizedFaceCandidate,
): number {
  return (
    right.importance - left.importance ||
    right.quality - left.quality ||
    left.timestampMs - right.timestampMs ||
    left.ordinal - right.ordinal ||
    left.id.localeCompare(right.id)
  )
}

function isLowerPriorityVictim({
  candidate,
  score,
  victim,
  victimScore,
}: {
  candidate: FaceRetainedCandidate<unknown>
  score: number
  victim: FaceRetainedCandidate<unknown> | null
  victimScore: number
}): boolean {
  if (victim === null) return true
  if (score !== victimScore) return score < victimScore
  return compareStrongest(candidate, victim) > 0
}

function bestPerSegment<T extends NormalizedFaceCandidate>(
  candidates: readonly T[],
): Map<number, T> {
  const best = new Map<number, T>()
  for (const candidate of candidates) {
    const current = best.get(candidate.segmentId)
    if (!current || compareStrongest(candidate, current) < 0) best.set(candidate.segmentId, candidate)
  }
  return best
}

function isProtectedCandidate(
  protectedBest: ReadonlyMap<number, NormalizedFaceCandidate>,
  candidate: NormalizedFaceCandidate,
): boolean {
  return protectedBest.get(candidate.segmentId)?.id === candidate.id
}

function evaluateCandidate<T>({
  candidate,
  selected,
  timeline,
  cache,
}: {
  candidate: NormalizedFaceCandidate
  selected: readonly SelectedCandidate<T>[]
  timeline: { start: number; end: number }
  cache: PairCache
}): SelectedCandidate<T> | null {
  const selectedMembers = selected.map((entry) => entry.candidate)
  const selectedNonAba = selectedMembers.filter((entry) => !entry.aba)
  if (
    !candidate.aba &&
    selectedNonAba.some(
      (selectedCandidate) =>
        pairMetrics({ left: selectedCandidate, right: candidate, cache }).similar,
    )
  ) {
    return null
  }
  if (
    candidate.aba &&
    selectedMembers.some(
      (selectedCandidate) =>
        selectedCandidate.aba &&
        pairMetrics({ left: selectedCandidate, right: candidate, cache }).similar,
    )
  ) {
    return null
  }
  const novelty = candidate.aba
    ? descriptorNovelty({ candidate, existing: selectedMembers, cache })
    : descriptorNovelty({ candidate, existing: selectedNonAba, cache })
  if (!candidate.aba && novelty <= FACE_MIN_NOVELTY) return null
  const uncoveredSpan = uncoveredSpanFraction({
    timestampMs: candidate.timestampMs,
    selected: selectedMembers,
    timeline,
  })
  return {
    candidate,
    payload: (candidate as { payload?: T }).payload,
    slot: (candidate as { slot?: number | null }).slot ?? null,
    novelty,
    uncoveredSpan,
    allocationScore: scoreFaceCandidate({
      importance: candidate.importance,
      novelty,
      quality: candidate.quality,
      uncoveredSpan,
    }),
    allocationReason: 'greedy',
    segmentProtected: false,
  }
}

function makeSeedSelected<T>({
  candidate,
  protectedBest,
}: {
  candidate: PoolCandidate<T>
  protectedBest: ReadonlyMap<number, NormalizedFaceCandidate>
}): SelectedCandidate<T> {
  return {
    candidate,
    payload: candidate.payload,
    slot: candidate.slot,
    novelty: 1,
    uncoveredSpan: 1,
    allocationScore: scoreFaceCandidate({
      importance: candidate.importance,
      novelty: 1,
      quality: candidate.quality,
      uncoveredSpan: 1,
    }),
    allocationReason: 'seed',
    segmentProtected: isProtectedCandidate(protectedBest, candidate),
  }
}

function makeFallbackSelected<T>({
  candidate,
  selected,
  timeline,
  reason,
  protectedBest,
  cache,
}: {
  candidate: PoolCandidate<T>
  selected: readonly SelectedCandidate<T>[]
  timeline: { start: number; end: number }
  reason: 'seed' | 'segment' | 'greedy'
  protectedBest: ReadonlyMap<number, NormalizedFaceCandidate>
  cache: PairCache
}): SelectedCandidate<T> {
  const selectedMembers = selected.map((entry) => entry.candidate)
  const selectedNonAba = selectedMembers.filter((entry) => !entry.aba)
  const novelty = candidate.aba
    ? descriptorNovelty({ candidate, existing: selectedMembers, cache })
    : descriptorNovelty({ candidate, existing: selectedNonAba, cache })
  const uncoveredSpan = uncoveredSpanFraction({
    timestampMs: candidate.timestampMs,
    selected: selected.map((entry) => entry.candidate),
    timeline,
  })
  return {
    candidate,
    payload: candidate.payload,
    slot: candidate.slot,
    novelty,
    uncoveredSpan,
    allocationScore: scoreFaceCandidate({
      importance: candidate.importance,
      novelty,
      quality: candidate.quality,
      uncoveredSpan,
    }),
    allocationReason: reason,
    segmentProtected: isProtectedCandidate(protectedBest, candidate),
  }
}

function makeSelectedCandidate<T>({
  candidate,
  reason,
  selected,
  timeline,
  protectedBest,
  cache,
}: {
  candidate: PoolCandidate<T>
  reason: 'seed' | 'segment' | 'greedy'
  selected: readonly SelectedCandidate<T>[]
  timeline: { start: number; end: number }
  protectedBest: ReadonlyMap<number, NormalizedFaceCandidate>
  cache: PairCache
}): SelectedCandidate<T> {
  if (selected.length === 0 && reason === 'seed') {
    return makeSeedSelected({ candidate, protectedBest })
  }
  const evaluation = evaluateCandidate({ candidate, selected, timeline, cache })
  if (evaluation === null) {
    return makeFallbackSelected({
      candidate,
      selected,
      timeline,
      reason,
      protectedBest,
      cache,
    })
  }
  return {
    ...evaluation,
    allocationReason: reason,
    segmentProtected: isProtectedCandidate(protectedBest, candidate),
  }
}

function addSelectedCandidate<T>({
  candidate,
  reason,
  selected,
  selectedIds,
  timeline,
  protectedBest,
  cache,
}: {
  candidate: PoolCandidate<T>
  reason: 'seed' | 'segment' | 'greedy'
  selected: SelectedCandidate<T>[]
  selectedIds: Set<string>
  timeline: { start: number; end: number }
  protectedBest: ReadonlyMap<number, NormalizedFaceCandidate>
  cache: PairCache
}): void {
  selected.push(
    makeSelectedCandidate({
      candidate,
      reason,
      selected,
      timeline,
      protectedBest,
      cache,
    }),
  )
  selectedIds.add(candidate.id)
}

function hasSelectedAbaMatch<T>({
  candidate,
  selected,
  cache,
}: {
  candidate: NormalizedFaceCandidate
  selected: readonly SelectedCandidate<T>[]
  cache: PairCache
}): boolean {
  if (!candidate.aba) return false
  return selected.some(
    (entry) =>
      entry.candidate.aba &&
      pairMetrics({ left: entry.candidate, right: candidate, cache }).similar,
  )
}

function addSegmentCandidates<T>({
  limit,
  protectedBest,
  selected,
  selectedIds,
  timeline,
  cache,
}: {
  limit: number
  protectedBest: ReadonlyMap<number, PoolCandidate<T>>
  selected: SelectedCandidate<T>[]
  selectedIds: Set<string>
  timeline: { start: number; end: number }
  cache: PairCache
}): void {
  const segmentEntries = [...protectedBest.values()]
    .filter((candidate) => !selectedIds.has(candidate.id))
    .sort(compareStrongest)
  for (const candidate of segmentEntries) {
    if (selected.length >= limit) break
    if (hasSelectedAbaMatch({ candidate, selected, cache })) continue
    addSelectedCandidate({
      candidate,
      reason: 'segment',
      selected,
      selectedIds,
      timeline,
      protectedBest,
      cache,
    })
  }
}

function findBestGreedyCandidate<T>({
  pool,
  selected,
  selectedIds,
  timeline,
  cache,
}: {
  pool: readonly PoolCandidate<T>[]
  selected: readonly SelectedCandidate<T>[]
  selectedIds: ReadonlySet<string>
  timeline: { start: number; end: number }
  cache: PairCache
}): SelectedCandidate<T> | null {
  let best: SelectedCandidate<T> | null = null
  for (const candidate of pool) {
    if (selectedIds.has(candidate.id)) continue
    const evaluation = evaluateCandidate({ candidate, selected, timeline, cache })
    if (evaluation === null) continue
    if (best === null || compareEvaluations(evaluation, best) < 0) best = evaluation
  }
  return best
}

function compareEvaluations<T>(
  left: SelectedCandidate<T>,
  right: SelectedCandidate<T>,
): number {
  return (
    right.allocationScore - left.allocationScore ||
    compareChronological(left.candidate, right.candidate)
  )
}

function fillGreedyCandidates<T>({
  limit,
  pool,
  selected,
  selectedIds,
  timeline,
  cache,
}: {
  limit: number
  pool: readonly PoolCandidate<T>[]
  selected: SelectedCandidate<T>[]
  selectedIds: Set<string>
  timeline: { start: number; end: number }
  cache: PairCache
}): void {
  while (selected.length < limit) {
    const best = findBestGreedyCandidate({ pool, selected, selectedIds, timeline, cache })
    if (best === null) return
    if (!best.candidate.aba && best.allocationScore < FACE_MIN_ALLOCATION_SCORE) return
    selected.push(best)
    selectedIds.add(best.candidate.id)
  }
}

function prioritizeAllocation<T>({
  selected,
  protectedBest,
}: {
  selected: readonly SelectedCandidate<T>[]
  protectedBest: ReadonlyMap<number, NormalizedFaceCandidate>
}): PrioritizedCandidate<T>[] {
  return [...selected]
    .sort((left, right) => compareChronological(left.candidate, right.candidate))
    .map((entry) => {
      const segmentProtected = isProtectedCandidate(protectedBest, entry.candidate)
      return {
        ...entry,
        segmentProtected,
        fallbackPriority: roundScore(
          entry.allocationScore +
            (entry.candidate.aba ? FACE_FALLBACK_ABA_BONUS : 0) +
            (segmentProtected ? FACE_FALLBACK_SEGMENT_BONUS : 0),
        ),
      }
    })
}

function rankAllocation<T>(
  prioritized: readonly PrioritizedCandidate<T>[],
): readonly FaceAllocationCandidate<T>[] {
  const priorityOrder = [...prioritized].sort(
    (left, right) =>
      right.fallbackPriority - left.fallbackPriority ||
      Number(right.candidate.aba) - Number(left.candidate.aba) ||
      compareChronological(left.candidate, right.candidate),
  )
  const rankById = new Map<string, number>()
  priorityOrder.forEach((entry, index) => rankById.set(entry.candidate.id, index + 1))
  return Object.freeze(
    prioritized.map((entry) =>
      Object.freeze({
        ...entry.candidate,
        payload: entry.payload,
        slot: entry.slot,
        novelty: entry.novelty,
        uncoveredSpan: entry.uncoveredSpan,
        allocationScore: entry.allocationScore,
        fallbackPriority: entry.fallbackPriority,
        fallbackRank: rankById.get(entry.candidate.id) ?? 0,
        allocationReason: entry.allocationReason,
        segmentProtected: entry.segmentProtected,
      }),
    ),
  )
}

function normalizePool<T>({
  candidates,
  resolveSegment,
}: {
  candidates: readonly FaceAllocatableCandidate<T>[]
  resolveSegment?: (eventId: number) => number
}): readonly PoolCandidate<T>[] {
  const seen = new Set<string>()
  for (const candidate of candidates) {
    validateCandidate(candidate)
    if (seen.has(candidate.id)) throw new RangeError(`Duplicate face candidate id: ${candidate.id}`)
    seen.add(candidate.id)
  }
  return candidates.map((candidate) => {
    const normalized = normalizeCandidate(candidate)
    const segmentId =
      normalized.eventId !== null && resolveSegment !== undefined
        ? resolveSegment(normalized.eventId)
        : normalized.segmentId
    const slot = (candidate as { slot?: unknown }).slot
    return {
      ...normalized,
      segmentId,
      payload: candidate.payload,
      slot: typeof slot === 'number' ? slot : null,
    }
  })
}

function allocateFaceCandidatesWithCache<T = unknown>({
  candidates,
  limit,
  resolveSegment,
  cache,
}: {
  candidates: readonly FaceAllocatableCandidate<T>[]
  limit: number
  resolveSegment?: (eventId: number) => number
  cache: PairCache
}): readonly FaceAllocationCandidate<T>[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > FACE_MAX_RETAINED) {
    throw new RangeError(`Face allocation limit must be between 1 and ${FACE_MAX_RETAINED}`)
  }
  if (candidates.length === 0) return Object.freeze([])
  const normalized = normalizePool({ candidates, resolveSegment })
  const visible = normalized.filter((candidate) => candidate.descriptor.visible)
  const pool = visible.length > 0 ? visible : normalized
  const seed = [...pool].sort(compareStrongest).at(0)
  if (seed === undefined) return Object.freeze([])
  const timeline = timelineBounds(pool)
  const protectedBest = bestPerSegment(pool)
  const selected: SelectedCandidate<T>[] = []
  const selectedIds = new Set<string>()
  addSelectedCandidate({
    candidate: seed,
    reason: 'seed',
    selected,
    selectedIds,
    timeline,
    protectedBest,
    cache,
  })
  addSegmentCandidates({
    limit,
    protectedBest,
    selected,
    selectedIds,
    timeline,
    cache,
  })
  fillGreedyCandidates({
    limit,
    pool,
    selected,
    selectedIds,
    timeline,
    cache,
  })
  return rankAllocation(prioritizeAllocation({ selected, protectedBest }))
}

export function allocateFaceCandidates<T = unknown>({
  candidates,
  limit = FACE_MAX_RETAINED,
  resolveSegment,
  comparisonCache,
}: {
  candidates: readonly FaceAllocatableCandidate<T>[]
  limit?: number
  resolveSegment?: (eventId: number) => number
  comparisonCache?: FaceComparisonCache
}): readonly FaceAllocationCandidate<T>[] {
  return allocateFaceCandidatesWithCache({
    candidates,
    limit,
    resolveSegment,
    cache: createIdPairCache(comparisonCache ?? new Map<string, PairMetrics>()),
  })
}

export const selectFaceCandidates = allocateFaceCandidates

export function orderFaceCandidatesForFallback<T = unknown>(
  candidates: readonly FaceAllocationCandidate<T>[],
): readonly FaceAllocationCandidate<T>[] {
  return Object.freeze(
    [...candidates].sort(
      (left, right) =>
        right.fallbackPriority - left.fallbackPriority ||
        Number(right.aba) - Number(left.aba) ||
        compareChronological(left, right),
    ),
  )
}

function mergeOccurrenceMetadata({
  normalized,
  target,
}: {
  normalized: NormalizedFaceCandidate
  target: FaceRetainedCandidate<unknown>
}): NormalizedFaceCandidate {
  return {
    ...normalized,
    eventKind: target.eventKind,
    stateId: target.stateId,
    aba: target.aba || normalized.aba,
    matchedEventId: target.aba ? target.matchedEventId : normalized.matchedEventId,
    matchedStateId: target.aba ? target.matchedStateId : normalized.matchedStateId,
    matchedTimestampMs: target.aba ? target.matchedTimestampMs : normalized.matchedTimestampMs,
    matchedOrdinal: target.aba ? target.matchedOrdinal : normalized.matchedOrdinal,
    interveningEventId: target.aba ? target.interveningEventId : normalized.interveningEventId,
    interveningStateId: target.aba ? target.interveningStateId : normalized.interveningStateId,
  }
}

export class FaceReservoir<T = unknown> {
  readonly limit: number
  private readonly resolveSegment: ((eventId: number) => number) | undefined
  private readonly slots: (FaceRetainedCandidate<T> | null)[]
  private pending: PendingAdmission | null = null
  private observedStartMs: number | null = null
  private observedEndMs: number | null = null
  private tokenCounter = 0
  private admissionCount = 0
  private committedCount = 0
  private skippedCount = 0
  private evictedCount = 0
  private abortedCount = 0
  private pairComparisons = 0
  private readonly committedPairs = createCommittedPairCache(FACE_MAX_COMMITTED_PAIR_ENTRIES)

  constructor(options: FaceReservoirOptions = {}) {
    const limit = options.limit ?? FACE_MAX_RETAINED
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > FACE_MAX_RETAINED) {
      throw new RangeError(`Face reservoir limit must be between 1 and ${FACE_MAX_RETAINED}`)
    }
    this.limit = limit
    this.resolveSegment = options.resolveSegment
    this.slots = Array.from({ length: limit }, () => null)
  }

  get retained(): readonly FaceRetainedCandidate<T>[] {
    return Object.freeze(
      this.slots.filter((slot): slot is FaceRetainedCandidate<T> => slot !== null),
    )
  }

  get retainedCount(): number {
    return this.slots.filter((slot) => slot !== null).length
  }

  get scratchInUse(): boolean {
    return this.pending !== null
  }

  get pendingDecision(): FaceAdmissionDecision | null {
    return this.pending?.decision ?? null
  }

  get stats(): FaceReservoirStats {
    return Object.freeze({
      retainedCount: this.retainedCount,
      capacity: this.limit,
      scratchInUse: this.scratchInUse,
      pendingToken: this.pending?.token ?? null,
      admissionCount: this.admissionCount,
      committedCount: this.committedCount,
      skippedCount: this.skippedCount,
      evictedCount: this.evictedCount,
      abortedCount: this.abortedCount,
      observedStartMs: this.observedStartMs,
      observedEndMs: this.observedEndMs,
      pairComparisons: this.pairComparisons,
      committedPairEntries: this.committedPairs.size(),
    })
  }

  admit(proposal: FaceCandidateProposal): FaceAdmissionDecision {
    if (this.pending !== null) throw new Error('Face admission already pending')
    validateCandidate(proposal)
    if (this.slots.some((slot) => slot?.id === proposal.id)) {
      throw new RangeError(`Duplicate face candidate id: ${proposal.id}`)
    }
    this.admissionCount += 1
    this.observeTimestamp(proposal.timestampMs)
    const normalized = this.withResolvedSegment(normalizeCandidate(proposal))
    const retained = this.retained
    const cache = this.createAdmissionPairCache()
    const abaDecision = this.evaluateAbaSaturation({ normalized, retained, cache })
    if (abaDecision) return abaDecision
    const target = this.findOccurrenceTarget({ normalized, retained })
    if (target !== null) {
      return this.admitOccurrenceReplacement({ normalized, target, retained, cache })
    }
    const sameStateDecision = this.evaluateSameStateAdmission({ normalized, retained, cache })
    if (sameStateDecision !== null) return sameStateDecision
    return this.admitByAllocator({ normalized, retained, cache })
  }

  private evaluateSameStateAdmission({
    normalized,
    retained,
    cache,
  }: {
    normalized: NormalizedFaceCandidate
    retained: readonly FaceRetainedCandidate<T>[]
    cache: PairCache
  }): FaceAdmissionDecision | null {
    if (normalized.aba) return null
    const sameState = retained.filter(
      (candidate) => pairMetrics({ left: candidate, right: normalized, cache }).similar,
    )
    if (sameState.length === 0) return null
    const replaceable = sameState.filter((candidate) => !candidate.aba)
    const best = [...replaceable].sort(compareStrongest).at(0)
    if (
      best === undefined ||
      normalized.quality <= best.quality + FACE_QUALITY_UPGRADE_MARGIN
    ) {
      return this.skipAdmission({ normalized, reason: 'redundant-state' })
    }
    const others = retained.filter((candidate) => candidate.slot !== best.slot)
    const novelty = descriptorNovelty({
      candidate: normalized,
      existing: others,
      cache,
    })
    const uncoveredSpan = uncoveredSpanFraction({
      timestampMs: normalized.timestampMs,
      selected: others,
      timeline: this.observedTimeline(),
    })
    return this.reserveDecision({
      action: 'replace',
      slot: best.slot,
      evicts: best.id,
      reason: 'quality-upgrade',
      normalized,
      novelty,
      uncoveredSpan,
      score: scoreFaceCandidate({
        importance: normalized.importance,
        novelty,
        quality: normalized.quality,
        uncoveredSpan,
      }),
    })
  }

  commit(token: string, payload: T): FaceRetainedCandidate<T> {
    const pending = this.pending
    if (!pending || pending.token !== token) {
      throw new Error('Unknown or expired face admission token')
    }
    const candidate: FaceRetainedCandidate<T> = Object.freeze({
      ...pending.normalized,
      slot: pending.slot,
      payload,
      admissionScore: pending.decision.score,
      admissionReason: pending.decision.reason,
    })
    // DESIGN: Mutate only after the complete candidate exists, so a failed
    // DESIGN: capture or construction never evicts the previous slot occupant.
    const previous = this.slots[pending.slot] ?? null
    this.slots[pending.slot] = candidate
    if (pending.decision.action === 'replace') {
      this.evictedCount += 1
      if (previous !== null) this.committedPairs.invalidate(previous.descriptor)
    }
    this.committedPairs.retainOnly(this.liveCommittedDescriptors())
    this.committedCount += 1
    this.pending = null
    return candidate
  }

  abort(token: string): boolean {
    if (!this.pending || this.pending.token !== token) return false
    this.pending = null
    this.abortedCount += 1
    return true
  }

  captureSync(
    proposal: FaceCandidateProposal,
    render: (decision: FaceAdmissionDecision) => T,
  ): FaceRetainedCandidate<T> | null {
    const decision = this.admit(proposal)
    if (!decision.promote || decision.token === null) return null
    const token = decision.token
    try {
      return this.commit(token, render(decision))
    } catch (error) {
      this.abort(token)
      throw error
    }
  }

  async capture(
    proposal: FaceCandidateProposal,
    render: (decision: FaceAdmissionDecision) => T | Promise<T>,
  ): Promise<FaceRetainedCandidate<T> | null> {
    const decision = this.admit(proposal)
    if (!decision.promote || decision.token === null) return null
    const token = decision.token
    try {
      const payload = await render(decision)
      return this.commit(token, payload)
    } catch (error) {
      this.abort(token)
      throw error
    }
  }

  allocate(options: { limit?: number } = {}): readonly FaceAllocationCandidate<T>[] {
    return allocateFaceCandidatesWithCache({
      candidates: this.retained,
      limit: options.limit ?? this.limit,
      resolveSegment: this.resolveSegment,
      cache: this.createAdmissionPairCache(),
    })
  }

  retainedReferenceFor(occurrenceId: number): FaceRetainedReference | null {
    const candidate = this.slots.find(
      (slot) => slot !== null && slot.eventId === occurrenceId,
    )
    if (candidate === null || candidate === undefined) return null
    return Object.freeze({
      occurrenceId,
      descriptor: candidate.descriptor,
      quality: candidate.quality,
      timestampMs: candidate.timestampMs,
      ordinal: candidate.ordinal,
    })
  }

  private liveCommittedDescriptors(): Set<FaceDescriptor> {
    const descriptors = new Set<FaceDescriptor>()
    for (const slot of this.slots) {
      if (slot !== null) descriptors.add(slot.descriptor)
    }
    return descriptors
  }

  private createAdmissionPairCache(): PairCache {
    return createAdmissionPairCache({
      committed: this.committedPairs,
      committedDescriptors: this.liveCommittedDescriptors(),
      onComparison: () => {
        this.pairComparisons += 1
      },
    })
  }

  private protectedBestFor(
    candidates: readonly NormalizedFaceCandidate[],
  ): ReadonlyMap<number, NormalizedFaceCandidate> {
    return bestPerSegment(candidates.map((candidate) => this.withResolvedSegment(candidate)))
  }

  private protectedIdsFor(candidates: readonly NormalizedFaceCandidate[]): Set<string> {
    return new Set(
      [...this.protectedBestFor(candidates).values()].map((candidate) => candidate.id),
    )
  }

  private candidateSegmentId(candidate: NormalizedFaceCandidate): number {
    if (candidate.eventId === null || this.resolveSegment === undefined) return candidate.segmentId
    return this.resolveSegment(candidate.eventId)
  }

  private hasMandatorySegmentCoverage({
    normalized,
    retained,
    allocation,
    promoted,
  }: {
    normalized: NormalizedFaceCandidate
    retained: readonly FaceRetainedCandidate<T>[]
    allocation: readonly FaceAllocationCandidate<T>[]
    promoted: FaceAllocationCandidate<T>
  }): boolean {
    if (!promoted.segmentProtected) return false
    if (promoted.allocationReason !== 'seed' && promoted.allocationReason !== 'segment') {
      return false
    }
    const segmentId = this.candidateSegmentId(normalized)
    if (promoted.segmentId !== segmentId) return false
    if (retained.some((candidate) => this.candidateSegmentId(candidate) === segmentId)) {
      return false
    }
    return allocation.every(
      (candidate) => candidate.id === promoted.id || candidate.segmentId !== segmentId,
    )
  }

  private observeTimestamp(timestampMs: number): void {
    if (this.observedStartMs === null || timestampMs < this.observedStartMs) {
      this.observedStartMs = timestampMs
    }
    if (this.observedEndMs === null || timestampMs > this.observedEndMs) {
      this.observedEndMs = timestampMs
    }
  }

  private withResolvedSegment(normalized: NormalizedFaceCandidate): NormalizedFaceCandidate {
    const segmentId = this.candidateSegmentId(normalized)
    if (segmentId === normalized.segmentId) return normalized
    return { ...normalized, segmentId }
  }

  private evaluateAbaSaturation({
    normalized,
    retained,
    cache,
  }: {
    normalized: NormalizedFaceCandidate
    retained: readonly FaceRetainedCandidate<T>[]
    cache: PairCache
  }): FaceAdmissionDecision | null {
    if (!normalized.aba) return null
    const repeated = retained.some(
      (candidate) =>
        candidate.aba && pairMetrics({ left: candidate, right: normalized, cache }).similar,
    )
    if (!repeated) return null
    return this.skipAdmission({ normalized, reason: 'repeated-aba' })
  }

  private findOccurrenceTarget({
    normalized,
    retained,
  }: {
    normalized: NormalizedFaceCandidate
    retained: readonly FaceRetainedCandidate<T>[]
  }): FaceRetainedCandidate<T> | null {
    const targetEventId = normalized.replacesEventId ?? normalized.eventId
    if (targetEventId === null) return null
    return retained.find((candidate) => candidate.eventId === targetEventId) ?? null
  }

  private admitOccurrenceReplacement({
    normalized,
    target,
    retained,
    cache,
  }: {
    normalized: NormalizedFaceCandidate
    target: FaceRetainedCandidate<T>
    retained: readonly FaceRetainedCandidate<T>[]
    cache: PairCache
  }): FaceAdmissionDecision {
    const candidate = this.withResolvedSegment(mergeOccurrenceMetadata({ normalized, target }))
    const qualityImproved = candidate.quality > target.quality + FACE_QUALITY_UPGRADE_MARGIN
    const displaced =
      compareFaceDescriptors(target.descriptor, candidate.descriptor).meanAbsoluteDifference >=
      FACE_EVENT_THRESHOLDS.cumulativeGlobalMad
    if (!qualityImproved && !displaced) {
      return this.skipAdmission({ normalized: candidate, reason: 'redundant-occurrence' })
    }
    const others = retained.filter((entry) => entry.slot !== target.slot)
    const novelty = candidate.aba
      ? 1
      : descriptorNovelty({ candidate, existing: others, cache })
    const uncoveredSpan = uncoveredSpanFraction({
      timestampMs: candidate.timestampMs,
      selected: others,
      timeline: this.observedTimeline(),
    })
    const score = scoreFaceCandidate({
      importance: candidate.importance,
      novelty,
      quality: candidate.quality,
      uncoveredSpan,
    })
    return this.reserveDecision({
      action: 'replace',
      slot: target.slot,
      evicts: target.id,
      reason: 'occurrence-replacement',
      normalized: candidate,
      novelty,
      uncoveredSpan,
      score,
    })
  }

  private admitByAllocator({
    normalized,
    retained,
    cache,
  }: {
    normalized: NormalizedFaceCandidate
    retained: readonly FaceRetainedCandidate<T>[]
    cache: PairCache
  }): FaceAdmissionDecision {
    const allocation = allocateFaceCandidatesWithCache({
      candidates: [...retained, normalized],
      limit: this.limit,
      resolveSegment: this.resolveSegment,
      cache,
    })
    const promoted = allocation.find((candidate) => candidate.id === normalized.id)
    if (!promoted) {
      const reason = retained.some(
        (candidate) => pairMetrics({ left: candidate, right: normalized, cache }).similar,
      )
        ? 'redundant-state'
        : 'not-selected-by-allocator'
      return this.skipAdmission({ normalized, reason })
    }
    const freeSlot = this.slots.findIndex((slot) => slot === null)
    if (freeSlot >= 0) {
      return this.reserveDecision({
        action: 'retain',
        slot: freeSlot,
        evicts: null,
        reason: normalized.aba ? 'aba-retain' : 'retained',
        normalized,
        novelty: promoted.novelty,
        uncoveredSpan: promoted.uncoveredSpan,
        score: promoted.allocationScore,
      })
    }
    const selectedIds = new Set(allocation.map((candidate) => candidate.id))
    const excluded = retained.filter((candidate) => !selectedIds.has(candidate.id))
    const protectedIds = this.protectedIdsFor([...retained, normalized])
    const mandatoryCoverage = this.hasMandatorySegmentCoverage({
      normalized,
      retained,
      allocation,
      promoted,
    })
    const victim = this.chooseVictim({
      excluded,
      allocation,
      promoted,
      normalized,
      cache,
      protectedIds,
      mandatoryCoverage,
    })
    if (victim === null) {
      return this.skipAdmission({ normalized, reason: 'not-selected-by-allocator' })
    }
    return this.reserveDecision({
      action: 'replace',
      slot: victim.slot,
      evicts: victim.id,
      reason: normalized.aba ? 'aba-replace' : 'replaced',
      normalized,
      novelty: promoted.novelty,
      uncoveredSpan: promoted.uncoveredSpan,
      score: promoted.allocationScore,
    })
  }

  private scoreAgainstSelection({
    candidate,
    selected,
    cache,
  }: {
    candidate: NormalizedFaceCandidate
    selected: readonly { id: string; timestampMs: number; descriptor: FaceDescriptor }[]
    cache: PairCache
  }): number {
    const novelty = candidate.aba
      ? 1
      : descriptorNovelty({ candidate, existing: selected, cache })
    const uncoveredSpan = uncoveredSpanFraction({
      timestampMs: candidate.timestampMs,
      selected,
      timeline: this.observedTimeline(),
    })
    return scoreFaceCandidate({
      importance: candidate.importance,
      novelty,
      quality: candidate.quality,
      uncoveredSpan,
    })
  }

  private lowestPriorityVictim({
    candidates,
    selected,
    cache,
  }: {
    candidates: readonly FaceRetainedCandidate<T>[]
    selected: readonly { id: string; timestampMs: number; descriptor: FaceDescriptor }[]
    cache: PairCache
  }): { victim: FaceRetainedCandidate<T> | null; victimScore: number } {
    let victim: FaceRetainedCandidate<T> | null = null
    let victimScore = Number.POSITIVE_INFINITY
    for (const candidate of candidates) {
      const score = this.scoreAgainstSelection({ candidate, selected, cache })
      if (isLowerPriorityVictim({ candidate, score, victim, victimScore })) {
        victim = candidate
        victimScore = score
      }
    }
    return { victim, victimScore }
  }

  private chooseVictim({
    excluded,
    allocation,
    promoted,
    normalized,
    cache,
    protectedIds,
    mandatoryCoverage,
  }: {
    excluded: readonly FaceRetainedCandidate<T>[]
    allocation: readonly FaceAllocationCandidate<T>[]
    promoted: FaceAllocationCandidate<T>
    normalized: NormalizedFaceCandidate
    cache: PairCache
    protectedIds: ReadonlySet<string>
    mandatoryCoverage: boolean
  }): FaceRetainedCandidate<T> | null {
    if (excluded.length === 0) return null
    const candidates = mandatoryCoverage
      ? excluded.filter((candidate) => !protectedIds.has(candidate.id))
      : excluded
    if (candidates.length === 0) return null
    const selectedOthers = allocation.filter((entry) => entry.id !== promoted.id)
    const { victim, victimScore } = this.lowestPriorityVictim({
      candidates,
      selected: selectedOthers,
      cache,
    })
    if (victim === null) return null
    if (
      !normalized.aba &&
      !mandatoryCoverage &&
      promoted.allocationScore <= victimScore + FACE_REPLACEMENT_MARGIN
    ) {
      return null
    }
    return victim
  }

  private reserveDecision({
    action,
    slot,
    evicts,
    reason,
    normalized,
    novelty,
    uncoveredSpan,
    score,
  }: {
    action: FaceAdmissionDecision['action']
    slot: number
    evicts: string | null
    reason: string
    normalized: NormalizedFaceCandidate
    novelty: number
    uncoveredSpan: number
    score: number
  }): FaceAdmissionDecision {
    this.tokenCounter += 1
    const token = `face-admission-${this.tokenCounter}`
    const decision: FaceAdmissionDecision = Object.freeze({
      action,
      promote: true,
      token,
      slot,
      evicts,
      reason,
      score,
      novelty,
      uncoveredSpan,
      quality: normalized.quality,
      importance: normalized.importance,
    })
    this.pending = { token, slot, normalized, decision }
    return decision
  }

  private observedTimeline(): { start: number; end: number } | undefined {
    if (this.observedStartMs === null || this.observedEndMs === null) return undefined
    return { start: this.observedStartMs, end: this.observedEndMs }
  }

  private skipAdmission({
    normalized,
    reason,
  }: {
    normalized: NormalizedFaceCandidate
    reason: string
  }): FaceAdmissionDecision {
    this.skippedCount += 1
    return Object.freeze({
      action: 'skip',
      promote: false,
      token: null,
      slot: null,
      evicts: null,
      reason,
      score: 0,
      novelty: 0,
      uncoveredSpan: 0,
      quality: normalized.quality,
      importance: normalized.importance,
    })
  }
}

export function createFaceReservoir<T = unknown>(
  options: FaceReservoirOptions = {},
): FaceReservoir<T> {
  return new FaceReservoir<T>(options)
}
