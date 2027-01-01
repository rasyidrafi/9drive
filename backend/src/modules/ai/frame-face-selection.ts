import { createHash } from 'node:crypto'
import {
  areFaceDescriptorsSimilar,
  FACE_CHROMA_HISTOGRAM_BINS,
  FACE_DESCRIPTOR_VERSION,
  FACE_LUMA_HISTOGRAM_BINS,
  FACE_LUMA_MAX_EDGE,
  FACE_LUMA_MAX_PIXELS,
  FACE_TILE_COUNT,
  type FaceDescriptor,
} from '../media-frames/face-events.js'
import {
  allocateFaceCandidates,
  type FaceAllocatableCandidate,
  type FaceAllocationCandidate,
} from '../media-frames/face-reservoir.js'
import type { Frame } from '../media-frames/sample.js'
import type { FaceSamplingMode, FrameFaceSamplingMetadata } from '../media-frames/types.js'

export type FaceFrameCandidate = { original: Frame; preview: Frame; index: number }

export const FACE_EVENT_SAMPLING_MODE: FaceSamplingMode = 'events-v1'
const EVENT_DESCRIPTOR_MAX_PIXELS = 64_000_000
const EVENT_DESCRIPTOR_CHROMA_LENGTH = FACE_TILE_COUNT * 2
type Candidate = FaceFrameCandidate
type Tile = { left: number; top: number; right: number; bottom: number }

const TILE_EDGE = 16
const MIN_TILE_PIXELS = 64
const RGBA_CHANNELS = 4
const ALPHA_CHANNEL = 3
const BYTE_MAX = 255
const MIN_LOCAL_CHANGE = 5
const FACE_TIME_BUCKETS = 4
const LUMA_DARK = 24
const LUMA_BRIGHT = 232
const REC709_RED = 0.2126
const REC709_GREEN = 0.7152
const REC709_BLUE = 0.0722
const DETAIL_SCALE = 32
const ADAPTIVE_FACE_LIMIT = 12
const ADAPTIVE_FACE_CANDIDATE_LIMIT = 12

function* tiles({ width, height }: Frame): Generator<Tile> {
  for (let top = 0; top < height; top += TILE_EDGE) {
    for (let left = 0; left < width; left += TILE_EDGE) {
      yield {
        left,
        top,
        right: Math.min(width, left + TILE_EDGE),
        bottom: Math.min(height, top + TILE_EDGE),
      }
    }
  }
}

function luma({ rgba }: Frame, offset: number) {
  return (
    ((REC709_RED * rgba.readUInt8(offset) +
      REC709_GREEN * rgba[offset + 1] +
      REC709_BLUE * rgba[offset + 2]) *
      rgba[offset + ALPHA_CHANNEL]) /
    BYTE_MAX
  )
}

function tileQuality({ left, top, right, bottom }: Tile, frame: Frame) {
  let exposed = 0
  let edges = 0
  for (let row = top; row < bottom; row++) {
    for (let col = left; col < right; col++) {
      const offset = (row * frame.width + col) * RGBA_CHANNELS
      const value = luma(frame, offset)
      if (value < LUMA_DARK || value > LUMA_BRIGHT) continue
      exposed++
      const horizontal = col > left ? value - luma(frame, offset - RGBA_CHANNELS) : 0
      const vertical = row > top ? value - luma(frame, offset - frame.width * RGBA_CHANNELS) : 0
      edges += horizontal * horizontal + vertical * vertical
    }
  }
  const area = (right - left) * (bottom - top)
  const coverage = exposed / area
  return { coverage, detail: coverage * Math.sqrt(edges / Math.max(area, MIN_TILE_PIXELS)) }
}

function videoQuality(frame: Frame) {
  let exposedTiles = 0
  let count = 0
  let detail = 0
  for (const tile of tiles(frame)) {
    const quality = tileQuality(tile, frame)
    exposedTiles += quality.coverage
    detail = Math.max(detail, quality.detail)
    count++
  }
  // WHY: One well-exposed, detailed region can matter more than the static background.
  return exposedTiles === 0 ? 0 : 1 + exposedTiles / count + Math.min(detail / DETAIL_SCALE, 2)
}

function tileDifference(
  { left, top, right, bottom }: Tile,
  { before, after }: { before: Frame; after: Frame },
) {
  let difference = 0
  for (let row = top; row < bottom; row++) {
    for (let col = left; col < right; col++) {
      const offset = (row * before.width + col) * RGBA_CHANNELS
      for (let channel = 0; channel < RGBA_CHANNELS; channel++) {
        difference += Math.abs(before.rgba[offset + channel] - after.rgba[offset + channel])
      }
    }
  }
  return difference / (RGBA_CHANNELS * Math.max(MIN_TILE_PIXELS, (right - left) * (bottom - top)))
}

function duplicates(before: Frame, after: Frame) {
  if (before.width !== after.width || before.height !== after.height) return false
  for (const tile of tiles(before)) {
    if (tileDifference(tile, { before, after }) >= MIN_LOCAL_CHANGE) return false
  }
  return true
}

type Ranked = Candidate & { bucket: number; quality: number }

function takeCandidates(order: Ranked[], { limit, diverse }: { limit: number; diverse: boolean }) {
  const selected: Ranked[] = []
  function fill(separateBuckets: boolean) {
    for (const candidate of order) {
      if (selected.length >= limit) break
      if (
        selected.some(
          (prior) =>
            prior === candidate ||
            (separateBuckets && prior.bucket === candidate.bucket) ||
            duplicates(prior.preview, candidate.preview),
        )
      )
        continue
      selected.push(candidate)
    }
  }
  fill(diverse)
  if (diverse) fill(false)
  return selected
}

export function selectFaceVideoCandidates(candidates: Candidate[], limit: number): Candidate[] {
  if (!candidates.length) return []
  const timestamps = candidates.map(({ original }) => original.timestampMs)
  const start = Math.min(...timestamps)
  const span = Math.max(...timestamps) - start
  const order = candidates
    .map((candidate) => ({
      ...candidate,
      quality: videoQuality(candidate.preview),
      bucket:
        span > 0
          ? Math.min(
              FACE_TIME_BUCKETS - 1,
              Math.floor((FACE_TIME_BUCKETS * (candidate.original.timestampMs - start)) / span),
            )
          : 0,
    }))
    .sort(
      (left, right) =>
        right.quality - left.quality ||
        left.original.timestampMs - right.original.timestampMs ||
        left.index - right.index,
    )
  const exposed = order.filter(({ quality }) => quality > 0)
  // WHY: Keep input valid even when every available canvas is clipped.
  if (!exposed.length) return order.slice(0, 1)
  return takeCandidates(exposed, { limit, diverse: span > 0 })
}

function chronological(candidates: Candidate[]): Candidate[] {
  return [...candidates].sort(
    (left, right) =>
      left.original.timestampMs - right.original.timestampMs || left.index - right.index,
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function readNullableInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null
  if (!isNonNegativeSafeInteger(value))
    throw new Error(`Invalid face sampling metadata ${field}.`)
  return value
}

function readNullableTimestamp(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new Error(`Invalid face sampling metadata ${field}.`)
  return value
}

function readUnitInterval(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1)
    throw new Error(`Invalid face sampling metadata ${field}.`)
  return value
}

function invalidDescriptor(): Error {
  return new Error('Invalid event face sampling descriptor.')
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isFixedUint8Array(value: unknown, length: number): boolean {
  return value instanceof Uint8Array && value.length === length
}

function isFixedUint32Array(value: unknown, length: number): boolean {
  return value instanceof Uint32Array && value.length === length
}

function readSourceDimensions(value: Record<string, unknown>): { width: number; height: number } {
  const sourceWidth = value.sourceWidth
  const sourceHeight = value.sourceHeight
  if (!isPositiveSafeInteger(sourceWidth) || !isPositiveSafeInteger(sourceHeight))
    throw invalidDescriptor()
  if (
    sourceWidth > EVENT_DESCRIPTOR_MAX_PIXELS ||
    sourceHeight > EVENT_DESCRIPTOR_MAX_PIXELS ||
    sourceWidth * sourceHeight > EVENT_DESCRIPTOR_MAX_PIXELS
  )
    throw invalidDescriptor()
  return { width: sourceWidth, height: sourceHeight }
}

function readLumaDimensions(
  value: Record<string, unknown>,
  source: { width: number; height: number },
): { width: number; height: number } {
  const lumaWidth = value.lumaWidth
  const lumaHeight = value.lumaHeight
  if (!isPositiveSafeInteger(lumaWidth) || !isPositiveSafeInteger(lumaHeight))
    throw invalidDescriptor()
  if (
    lumaWidth > FACE_LUMA_MAX_EDGE ||
    lumaHeight > FACE_LUMA_MAX_EDGE ||
    lumaWidth * lumaHeight > FACE_LUMA_MAX_PIXELS ||
    lumaWidth > source.width ||
    lumaHeight > source.height
  )
    throw invalidDescriptor()
  return { width: lumaWidth, height: lumaHeight }
}

function hasDescriptorGridArrays(
  value: Record<string, unknown>,
  { width, height }: { width: number; height: number },
): boolean {
  const size = width * height
  return (
    value.luma instanceof Uint8Array &&
    value.luma.length === size &&
    value.alpha instanceof Uint8Array &&
    value.alpha.length === size &&
    value.chroma instanceof Uint8Array &&
    value.chroma.length === EVENT_DESCRIPTOR_CHROMA_LENGTH
  )
}

function hasDescriptorTileArrays(value: Record<string, unknown>): boolean {
  return (
    isFixedUint8Array(value.tileLuma, FACE_TILE_COUNT) &&
    isFixedUint8Array(value.tileAlpha, FACE_TILE_COUNT) &&
    isFixedUint8Array(value.tileTexture, FACE_TILE_COUNT)
  )
}

function hasDescriptorHistograms(value: Record<string, unknown>): boolean {
  return (
    isFixedUint32Array(value.lumaHistogram, FACE_LUMA_HISTOGRAM_BINS) &&
    isFixedUint32Array(value.chromaHistogram, FACE_CHROMA_HISTOGRAM_BINS)
  )
}

function isFiniteDescriptorMetric(value: Record<string, unknown>): boolean {
  return (
    isFiniteNumber(value.aspectRatio) &&
    value.aspectRatio > 0 &&
    isFiniteNumber(value.alphaCoverage) &&
    isFiniteNumber(value.meanLuma) &&
    isFiniteNumber(value.medianLuma) &&
    isFiniteNumber(value.texture) &&
    isFiniteNumber(value.quality)
  )
}

function readEventDescriptor(value: unknown): FaceDescriptor {
  if (!isRecord(value) || value.version !== FACE_DESCRIPTOR_VERSION) throw invalidDescriptor()
  const source = readSourceDimensions(value)
  const dimensions = readLumaDimensions(value, source)
  if (!hasDescriptorGridArrays(value, dimensions)) throw invalidDescriptor()
  if (!hasDescriptorTileArrays(value)) throw invalidDescriptor()
  if (!hasDescriptorHistograms(value)) throw invalidDescriptor()
  if (typeof value.visible !== 'boolean') throw invalidDescriptor()
  if (!isFiniteDescriptorMetric(value)) throw invalidDescriptor()
  return value as unknown as FaceDescriptor
}

export type EventFrameMetadata = Readonly<{
  mode: FaceSamplingMode
  candidateId: string
  descriptor: FaceDescriptor
  timestampMs: number
  ordinal: number
  segmentId: number
  eventId: number | null
  stateId: number | null
  previousStateId: number | null
  eventKind: FrameFaceSamplingMetadata['eventKind']
  importance: number
  quality: number
  aba: boolean
  fallback: boolean
  matchedEventId: number | null
  matchedStateId: number | null
  matchedTimestampMs: number | null
  matchedOrdinal: number | null
  interveningEventId: number | null
  interveningStateId: number | null
  replacesEventId: number | null
}>

function readMetadataRecord(value: unknown, inputIndex: number): Record<string, unknown> {
  if (!isRecord(value))
    throw new Error(`Event face sampling metadata is required for frame ${String(inputIndex)}.`)
  return value
}

function readMetadataMode(value: Record<string, unknown>): void {
  if (value.mode === FACE_EVENT_SAMPLING_MODE) return
  if (typeof value.mode === 'string' && value.mode.length > 0)
    throw new Error('Unknown face sampling mode')
  throw new Error('Invalid face sampling metadata mode.')
}

function readMetadataTimestamp(value: Record<string, unknown>, frame: Frame): number {
  if (!isFiniteNumber(frame.timestampMs) || frame.timestampMs < 0)
    throw new Error('Invalid frame timestamp for event face sampling.')
  if (value.timestampMs !== frame.timestampMs)
    throw new Error('Event face sampling metadata timestamp does not match the frame.')
  return frame.timestampMs
}

function readMetadataInteger(value: unknown, field: string): number {
  if (!isNonNegativeSafeInteger(value))
    throw new Error(`Invalid face sampling metadata ${field}.`)
  return value
}

function readMetadataBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean')
    throw new Error(`Invalid face sampling metadata ${field}.`)
  return value
}

function readCandidateId({
  value,
  fallback,
  aba,
  ordinal,
  inputIndex,
}: {
  value: Record<string, unknown>
  fallback: boolean
  aba: boolean
  ordinal: number
  inputIndex: number
}): string {
  if (value.promoted !== undefined && typeof value.promoted !== 'boolean')
    throw new Error('Invalid face sampling metadata promoted.')
  if (fallback) {
    if (
      (value.candidateId !== null && value.candidateId !== undefined) ||
      aba ||
      value.promoted === true
    )
      throw new Error('Invalid fallback face sampling metadata.')
    return `fallback:${String(ordinal)}:${String(inputIndex)}`
  }
  if (typeof value.candidateId !== 'string' || value.candidateId.length === 0)
    throw new Error('Invalid face sampling metadata candidateId.')
  return value.candidateId
}

function readEventKind(value: unknown): FrameFaceSamplingMetadata['eventKind'] {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string')
    throw new Error('Invalid face sampling metadata eventKind.')
  return value as FrameFaceSamplingMetadata['eventKind']
}

function readEventMetadata(frame: Frame, inputIndex: number): EventFrameMetadata {
  const value = readMetadataRecord(frame.faceSampling, inputIndex)
  readMetadataMode(value)
  const timestampMs = readMetadataTimestamp(value, frame)
  const ordinal = readMetadataInteger(value.ordinal, 'ordinal')
  const segmentId = readMetadataInteger(value.segmentId, 'segmentId')
  const aba = readMetadataBoolean(value.aba, 'aba')
  const fallback = readMetadataBoolean(value.fallback, 'fallback')
  const candidateId = readCandidateId({ value, fallback, aba, ordinal, inputIndex })
  return Object.freeze({
    mode: FACE_EVENT_SAMPLING_MODE,
    candidateId,
    descriptor: readEventDescriptor(value.descriptor),
    timestampMs,
    ordinal,
    segmentId,
    eventId: readNullableInteger(value.eventId, 'eventId'),
    stateId: readNullableInteger(value.stateId, 'stateId'),
    previousStateId: readNullableInteger(value.previousStateId, 'previousStateId'),
    eventKind: readEventKind(value.eventKind),
    importance: readUnitInterval(value.importance, 'importance'),
    quality: readUnitInterval(value.quality, 'quality'),
    aba,
    fallback,
    matchedEventId: readNullableInteger(value.matchedEventId, 'matchedEventId'),
    matchedStateId: readNullableInteger(value.matchedStateId, 'matchedStateId'),
    matchedTimestampMs: readNullableTimestamp(value.matchedTimestampMs, 'matchedTimestampMs'),
    matchedOrdinal: readNullableInteger(value.matchedOrdinal, 'matchedOrdinal'),
    interveningEventId: readNullableInteger(value.interveningEventId, 'interveningEventId'),
    interveningStateId: readNullableInteger(value.interveningStateId, 'interveningStateId'),
    replacesEventId: readNullableInteger(value.replacesEventId, 'replacesEventId'),
  })
}

export type EventLinkCandidate = {
  index: number
  timestampMs: number
  ordinal?: number
  eventId?: number | null
  stateId?: number | null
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
  rgba?: Buffer
  width?: number
  height?: number
  encoded?: Buffer
}

export type EventLink<T extends EventLinkCandidate> = Readonly<{
  genuineAba: boolean
  matched: T | null
  witness: T | null
}>

export type EventViewRelations<T extends EventLinkCandidate> = Readonly<{
  pairComparisons: number
  sameView: (left: T, right: T) => boolean
  definitelyDistinct: (left: T, right: T) => boolean
}>

function linkOrdinal(candidate: EventLinkCandidate): number {
  return candidate.ordinal ?? candidate.index
}

function compareEventChronology(left: EventLinkCandidate, right: EventLinkCandidate): number {
  return (
    left.timestampMs - right.timestampMs ||
    linkOrdinal(left) - linkOrdinal(right) ||
    left.index - right.index
  )
}

function hasComparableRgba(left: EventLinkCandidate, right: EventLinkCandidate): boolean {
  if (left.width === undefined || right.width === undefined) return true
  if (left.height === undefined || right.height === undefined) return true
  return left.width === right.width && left.height === right.height
}

function sameRgbaView(left: EventLinkCandidate, right: EventLinkCandidate): boolean {
  if (left.rgba === undefined || right.rgba === undefined) return false
  if (!left.rgba.equals(right.rgba)) return false
  return hasComparableRgba(left, right)
}

function sameEncodedView(left: EventLinkCandidate, right: EventLinkCandidate): boolean {
  return (
    left.encoded !== undefined &&
    right.encoded !== undefined &&
    left.encoded.equals(right.encoded)
  )
}

type EventViewClassification = Readonly<{
  same: boolean
  distinct: boolean
}>

function classifyEventFaceViews(
  left: EventLinkCandidate,
  right: EventLinkCandidate,
): EventViewClassification {
  if (sameRgbaView(left, right) || sameEncodedView(left, right))
    return { same: true, distinct: false }
  if (left.descriptor === undefined || right.descriptor === undefined)
    return { same: false, distinct: false }
  const similar = areFaceDescriptorsSimilar({ left: left.descriptor, right: right.descriptor })
  return { same: similar, distinct: !similar }
}

export function sameEventFaceView(left: EventLinkCandidate, right: EventLinkCandidate): boolean {
  if (left === right) return true
  return classifyEventFaceViews(left, right).same
}

type EventViewMatrix = Readonly<{
  size: number
  pairComparisons: number
  same: Uint8Array
  distinct: Uint8Array
}>

type EventViewPair<T extends EventLinkCandidate> = Readonly<{
  leftIndex: number
  rightIndex: number
  left: T
  right: T
}>

function eventViewPairs<T extends EventLinkCandidate>(
  candidates: readonly T[],
): EventViewPair<T>[] {
  const pairs: EventViewPair<T>[] = []
  for (let leftIndex = 0; leftIndex < candidates.length; leftIndex++) {
    const left = candidates.at(leftIndex)
    if (left === undefined) continue
    for (let rightIndex = leftIndex + 1; rightIndex < candidates.length; rightIndex++) {
      const right = candidates.at(rightIndex)
      if (right === undefined) continue
      pairs.push({ leftIndex, rightIndex, left, right })
    }
  }
  return pairs
}

function buildEventViewMatrix<T extends EventLinkCandidate>(
  candidates: readonly T[],
): EventViewMatrix {
  const size = candidates.length
  const same = new Uint8Array(size * size)
  const distinct = new Uint8Array(size * size)
  const pairs = eventViewPairs(candidates)
  for (const { leftIndex, rightIndex, left, right } of pairs) {
    const classification = classifyEventFaceViews(left, right)
    const forward = leftIndex * size + rightIndex
    const backward = rightIndex * size + leftIndex
    same.fill(classification.same ? 1 : 0, forward, forward + 1)
    same.fill(classification.same ? 1 : 0, backward, backward + 1)
    distinct.fill(classification.distinct ? 1 : 0, forward, forward + 1)
    distinct.fill(classification.distinct ? 1 : 0, backward, backward + 1)
  }
  return { size, pairComparisons: pairs.length, same, distinct }
}

function lookupEventViewRelation<T extends EventLinkCandidate>({
  left,
  right,
  positions,
  matrix,
  relation,
}: {
  left: T
  right: T
  positions: ReadonlyMap<T, number>
  matrix: EventViewMatrix
  relation: 'same' | 'distinct'
}): boolean {
  if (left === right) return relation === 'same'
  const leftIndex = positions.get(left)
  const rightIndex = positions.get(right)
  if (leftIndex === undefined || rightIndex === undefined) {
    const classification = classifyEventFaceViews(left, right)
    return relation === 'same' ? classification.same : classification.distinct
  }
  const flags = relation === 'same' ? matrix.same : matrix.distinct
  return flags.at(leftIndex * matrix.size + rightIndex) === 1
}

export function createEventViewRelations<T extends EventLinkCandidate>(
  candidates: readonly T[],
): EventViewRelations<T> {
  const positions = new Map<T, number>()
  candidates.forEach((candidate, index) => positions.set(candidate, index))
  const matrix = buildEventViewMatrix(candidates)
  return Object.freeze({
    pairComparisons: matrix.pairComparisons,
    sameView: (left: T, right: T) =>
      lookupEventViewRelation({ left, right, positions, matrix, relation: 'same' }),
    definitelyDistinct: (left: T, right: T) =>
      lookupEventViewRelation({ left, right, positions, matrix, relation: 'distinct' }),
  })
}

function hasReference(value: number | null | undefined): value is number {
  return value !== null && value !== undefined
}

function matchesTimestampOrOrdinalReference(
  candidate: EventLinkCandidate,
  other: EventLinkCandidate,
): boolean {
  if (hasReference(candidate.matchedTimestampMs)) {
    if (other.timestampMs !== candidate.matchedTimestampMs) return false
    return (
      !hasReference(candidate.matchedOrdinal) ||
      linkOrdinal(other) === candidate.matchedOrdinal
    )
  }
  return (
    hasReference(candidate.matchedOrdinal) &&
    linkOrdinal(other) === candidate.matchedOrdinal
  )
}

function isBetweenChronology({
  earlier,
  middle,
  later,
}: {
  earlier: EventLinkCandidate
  middle: EventLinkCandidate
  later: EventLinkCandidate
}): boolean {
  return (
    compareEventChronology(earlier, middle) < 0 &&
    compareEventChronology(middle, later) < 0
  )
}

function exactMatchedChoices<T extends EventLinkCandidate>({
  candidate,
  ordered,
  exactIndex,
}: {
  candidate: T
  ordered: readonly T[]
  exactIndex: number
}): T[] {
  const match = ordered.find(
    (other) =>
      other !== candidate &&
      other.index === exactIndex &&
      compareEventChronology(other, candidate) < 0,
  )
  return match === undefined ? [] : [match]
}

function weakerMatchedChoices<T extends EventLinkCandidate>(
  candidate: T,
  ordered: readonly T[],
): T[] {
  const earlier = ordered.filter(
    (other) => other !== candidate && compareEventChronology(other, candidate) < 0,
  )
  // WHY: An explicit event occurrence ID is authoritative; weaker references never substitute for it.
  if (hasReference(candidate.matchedEventId))
    return earlier.filter((other) => other.eventId === candidate.matchedEventId)
  if (hasReference(candidate.matchedStateId))
    return earlier.filter((other) => other.stateId === candidate.matchedStateId)
  return earlier.filter((other) => matchesTimestampOrOrdinalReference(candidate, other))
}

function matchedChoicesFor<T extends EventLinkCandidate>(
  candidate: T,
  ordered: readonly T[],
): T[] {
  if (hasReference(candidate.matchedCandidateIndex))
    return exactMatchedChoices({
      candidate,
      ordered,
      exactIndex: candidate.matchedCandidateIndex,
    })
  return weakerMatchedChoices(candidate, ordered)
}

function exactWitnessChoices<T extends EventLinkCandidate>({
  candidate,
  matched,
  ordered,
  exactIndex,
}: {
  candidate: T
  matched: T
  ordered: readonly T[]
  exactIndex: number
}): T[] {
  const match = ordered.find(
    (other) =>
      other !== candidate &&
      other !== matched &&
      other.index === exactIndex &&
      isBetweenChronology({ earlier: matched, middle: other, later: candidate }),
  )
  return match === undefined ? [] : [match]
}

function weakerWitnessChoices<T extends EventLinkCandidate>({
  candidate,
  matched,
  ordered,
}: {
  candidate: T
  matched: T
  ordered: readonly T[]
}): T[] {
  const between = ordered.filter(
    (other) =>
      other !== candidate &&
      other !== matched &&
      isBetweenChronology({ earlier: matched, middle: other, later: candidate }),
  )
  // WHY: Never fall back to a same-state occurrence when the explicit intervening event is missing.
  if (hasReference(candidate.interveningEventId))
    return between.filter((other) => other.eventId === candidate.interveningEventId)
  if (hasReference(candidate.interveningStateId))
    return between.filter((other) => other.stateId === candidate.interveningStateId)
  return []
}

function witnessChoicesFor<T extends EventLinkCandidate>({
  candidate,
  matched,
  ordered,
}: {
  candidate: T
  matched: T
  ordered: readonly T[]
}): T[] {
  if (hasReference(candidate.witnessCandidateIndex))
    return exactWitnessChoices({
      candidate,
      matched,
      ordered,
      exactIndex: candidate.witnessCandidateIndex,
    })
  return weakerWitnessChoices({ candidate, matched, ordered })
}

function resolveEventLink<T extends EventLinkCandidate>({
  candidate,
  ordered,
  relations,
}: {
  candidate: T
  ordered: readonly T[]
  relations: EventViewRelations<T>
}): EventLink<T> {
  const matchedChoices = matchedChoicesFor(candidate, ordered)
  for (const matched of matchedChoices) {
    if (relations.definitelyDistinct(matched, candidate)) continue
    const witnessChoices = witnessChoicesFor({ candidate, matched, ordered })
    for (const witness of witnessChoices) {
      if (relations.sameView(witness, candidate)) continue
      if (relations.sameView(witness, matched)) continue
      return Object.freeze({ genuineAba: true, matched, witness })
    }
  }
  return Object.freeze({ genuineAba: false, matched: matchedChoices[0] ?? null, witness: null })
}

export function resolveEventLinks<T extends EventLinkCandidate>(
  candidates: readonly T[],
  relations: EventViewRelations<T> = createEventViewRelations(candidates),
): Map<T, EventLink<T>> {
  const ordered = [...candidates].sort(compareEventChronology)
  const links = new Map<T, EventLink<T>>()
  for (const candidate of ordered) {
    if (candidate.aba !== true) {
      links.set(candidate, Object.freeze({ genuineAba: false, matched: null, witness: null }))
      continue
    }
    links.set(candidate, resolveEventLink({ candidate, ordered, relations }))
  }
  return links
}

type EventCandidate = EventFrameMetadata & {
  candidate: FaceFrameCandidate
  index: number
  rgba: Buffer
  width: number
  height: number
}

export type EventFaceSelection = Readonly<{
  candidate: FaceFrameCandidate
  metadata: EventFrameMetadata
  genuineAba: boolean
  matched: FaceFrameCandidate | null
  witness: FaceFrameCandidate | null
  allocationScore: number
  fallbackPriority: number
  fallbackRank: number
  segmentProtected: boolean
}>

function compareEventRepresentative(left: EventCandidate, right: EventCandidate): number {
  return (
    right.importance - left.importance ||
    right.quality - left.quality ||
    compareEventChronology(left, right)
  )
}

function readEventEntries(candidates: Candidate[], signal?: AbortSignal): EventCandidate[] {
  const ids = new Set<string>()
  return candidates.map((candidate) => {
    signal?.throwIfAborted()
    const metadata = readEventMetadata(candidate.original, candidate.index)
    if (ids.has(metadata.candidateId))
      throw new Error(`Duplicate face candidate id: ${metadata.candidateId}`)
    ids.add(metadata.candidateId)
    return {
      ...metadata,
      candidate,
      index: candidate.index,
      rgba: candidate.original.rgba,
      width: candidate.original.width,
      height: candidate.original.height,
    }
  })
}

function protectAbaEntries(
  entries: readonly EventCandidate[],
  links: ReadonlyMap<EventCandidate, EventLink<EventCandidate>>,
): Set<EventCandidate> {
  const protectedEntries = new Set<EventCandidate>()
  for (const entry of entries) {
    const link = links.get(entry)
    if (link?.genuineAba !== true) continue
    protectedEntries.add(entry)
    if (link.matched !== null) protectedEntries.add(link.matched)
    if (link.witness !== null) protectedEntries.add(link.witness)
  }
  return protectedEntries
}

function deduplicateEventEntries({
  entries,
  protectedEntries,
  relations,
  signal,
}: {
  entries: readonly EventCandidate[]
  protectedEntries: ReadonlySet<EventCandidate>
  relations: EventViewRelations<EventCandidate>
  signal?: AbortSignal
}): EventCandidate[] {
  const groups: Array<{ anchor: EventCandidate; members: EventCandidate[] }> = []
  for (const entry of entries) {
    if (protectedEntries.has(entry)) continue
    signal?.throwIfAborted()
    const group = groups.find(({ anchor }) => relations.sameView(anchor, entry))
    if (group) group.members.push(entry)
    else groups.push({ anchor: entry, members: [entry] })
  }
  const kept = entries.filter((entry) => protectedEntries.has(entry))
  const representatives: EventCandidate[] = []
  for (const { members } of groups) {
    const representative = [...members].sort(compareEventRepresentative).at(0)
    if (representative !== undefined) representatives.push(representative)
  }
  representatives.sort(compareEventChronology)
  for (const representative of representatives) {
    if (kept.some((entry) => relations.sameView(entry, representative))) continue
    kept.push(representative)
  }
  return kept.sort(compareEventChronology)
}

function buildEventProposals(
  kept: readonly EventCandidate[],
  links: ReadonlyMap<EventCandidate, EventLink<EventCandidate>>,
): FaceAllocatableCandidate<EventCandidate>[] {
  return kept.map((entry) => {
    const link = links.get(entry)
    return {
      id: entry.candidateId,
      descriptor: entry.descriptor,
      timestampMs: entry.timestampMs,
      ordinal: entry.ordinal,
      importance: entry.importance,
      quality: entry.quality,
      segmentId: entry.segmentId,
      stateId: entry.stateId,
      previousStateId: entry.previousStateId,
      eventId: entry.eventId,
      eventKind: entry.eventKind,
      aba: link?.genuineAba === true,
      matchedEventId: entry.matchedEventId,
      matchedStateId: entry.matchedStateId,
      matchedTimestampMs: entry.matchedTimestampMs,
      matchedOrdinal: entry.matchedOrdinal,
      interveningEventId: entry.interveningEventId,
      interveningStateId: entry.interveningStateId,
      replacesEventId: entry.replacesEventId,
      payload: entry,
    }
  })
}

function buildEventSelection({
  entry,
  allocated,
  genuineAba,
  matched,
  witness,
}: {
  entry: EventCandidate
  allocated: FaceAllocationCandidate<EventCandidate>
  genuineAba: boolean
  matched: EventCandidate | null
  witness: EventCandidate | null
}): EventFaceSelection {
  return Object.freeze({
    candidate: entry.candidate,
    metadata: entry,
    genuineAba,
    matched: genuineAba ? (matched?.candidate ?? null) : null,
    witness: genuineAba ? (witness?.candidate ?? null) : null,
    allocationScore: allocated.allocationScore,
    fallbackPriority: allocated.fallbackPriority,
    fallbackRank: allocated.fallbackRank,
    segmentProtected: allocated.segmentProtected,
  })
}

function acceptUnpairedEventEntry({
  entry,
  allocated,
  acceptedEntries,
  relations,
}: {
  entry: EventCandidate
  allocated: FaceAllocationCandidate<EventCandidate>
  acceptedEntries: readonly EventCandidate[]
  relations: EventViewRelations<EventCandidate>
}): EventFaceSelection | null {
  if (acceptedEntries.some((prior) => relations.sameView(prior, entry))) return null
  return buildEventSelection({ entry, allocated, genuineAba: false, matched: null, witness: null })
}

function hasOtherSameView({
  entry,
  matched,
  acceptedEntries,
  relations,
}: {
  entry: EventCandidate
  matched: EventCandidate
  acceptedEntries: readonly EventCandidate[]
  relations: EventViewRelations<EventCandidate>
}): boolean {
  return acceptedEntries.some(
    (prior) => prior !== matched && relations.sameView(prior, entry),
  )
}

type EventBundle = {
  matched: EventCandidate
  witness: EventCandidate
}

function eventBundle(link: EventLink<EventCandidate> | undefined): EventBundle | null {
  if (link?.genuineAba !== true) return null
  if (link.matched === null || link.witness === null) return null
  return { matched: link.matched, witness: link.witness }
}

function bundleIsPresent({
  bundle,
  acceptedEntries,
}: {
  bundle: EventBundle
  acceptedEntries: readonly EventCandidate[]
}): boolean {
  return (
    acceptedEntries.includes(bundle.matched) && acceptedEntries.includes(bundle.witness)
  )
}

function acceptEventAllocationEntry({
  entry,
  allocated,
  link,
  acceptedEntries,
  relations,
}: {
  entry: EventCandidate
  allocated: FaceAllocationCandidate<EventCandidate>
  link: EventLink<EventCandidate> | undefined
  acceptedEntries: readonly EventCandidate[]
  relations: EventViewRelations<EventCandidate>
}): EventFaceSelection | null {
  const bundle = eventBundle(link)
  if (bundle === null) {
    return acceptUnpairedEventEntry({ entry, allocated, acceptedEntries, relations })
  }
  if (!bundleIsPresent({ bundle, acceptedEntries })) {
    return acceptUnpairedEventEntry({ entry, allocated, acceptedEntries, relations })
  }
  if (hasOtherSameView({ entry, matched: bundle.matched, acceptedEntries, relations }))
    return null
  return buildEventSelection({
    entry,
    allocated,
    genuineAba: true,
    matched: bundle.matched,
    witness: bundle.witness,
  })
}

function acceptEventAllocation({
  selectedEntries,
  links,
  relations,
  signal,
}: {
  selectedEntries: readonly {
    entry: EventCandidate
    allocated: FaceAllocationCandidate<EventCandidate>
  }[]
  links: ReadonlyMap<EventCandidate, EventLink<EventCandidate>>
  relations: EventViewRelations<EventCandidate>
  signal?: AbortSignal
}): EventFaceSelection[] {
  const acceptedEntries: EventCandidate[] = []
  const accepted: EventFaceSelection[] = []
  for (const { entry, allocated } of selectedEntries) {
    signal?.throwIfAborted()
    const selection = acceptEventAllocationEntry({
      entry,
      allocated,
      link: links.get(entry),
      acceptedEntries,
      relations,
    })
    if (selection === null) continue
    acceptedEntries.push(entry)
    accepted.push(selection)
  }
  return accepted
}

export function selectEventFaceCandidates(
  candidates: Candidate[],
  { limit = ADAPTIVE_FACE_LIMIT, signal }: { limit?: number; signal?: AbortSignal } = {},
): EventFaceSelection[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > ADAPTIVE_FACE_LIMIT)
    throw new RangeError('Invalid adaptive face frame limit.')
  if (candidates.length > ADAPTIVE_FACE_LIMIT)
    throw new Error('Too many adaptive face candidates.')
  if (candidates.length === 0) return []
  signal?.throwIfAborted()
  const entries = readEventEntries(candidates, signal)
  const relations = createEventViewRelations(entries)
  const links = resolveEventLinks(entries, relations)
  const protectedEntries = protectAbaEntries(entries, links)
  const kept = deduplicateEventEntries({ entries, protectedEntries, relations, signal })
  const proposals = buildEventProposals(kept, links)
  const allocation = allocateFaceCandidates({
    candidates: proposals,
    limit: Math.min(limit, ADAPTIVE_FACE_LIMIT),
  })
  const selectedEntries = allocation
    .map((allocated) => {
      const entry = allocated.payload
      if (entry === undefined) throw new Error('Event face allocation lost its candidate.')
      return { entry, allocated }
    })
    .sort((left, right) => compareEventChronology(left.entry, right.entry))
  return acceptEventAllocation({ selectedEntries, links, relations, signal })
}

function exactDistinct(candidates: Candidate[]): Candidate[] {
  const earliest = new Map<string, Candidate[]>()
  const distinct: Candidate[] = []
  for (const candidate of chronological(candidates)) {
    const { original } = candidate
    const digest = createHash('sha256').update(original.rgba).digest('hex')
    const key = `${original.width}x${original.height}:${digest}`
    const collisions = earliest.get(key) ?? []
    if (collisions.some(({ original: prior }) => prior.rgba.equals(original.rgba))) continue
    collisions.push(candidate)
    earliest.set(key, collisions)
    distinct.push(candidate)
  }
  return distinct
}

function validateReachableDisplays(reachableDisplays?: number): void {
  if (
    reachableDisplays !== undefined &&
    (!Number.isSafeInteger(reachableDisplays) || reachableDisplays < 0)
  ) {
    throw new Error('Invalid reachable display count.')
  }
}

export function resolveFaceSamplingMode(value: unknown): FaceSamplingMode | undefined {
  if (value === undefined) return undefined
  if (value !== FACE_EVENT_SAMPLING_MODE) throw new Error('Unknown face sampling mode')
  return FACE_EVENT_SAMPLING_MODE
}

function selectEventAdaptiveFaceCandidates({
  candidates,
  faceSampling,
  signal,
}: {
  candidates: Candidate[]
  faceSampling: unknown
  signal?: AbortSignal
}): Candidate[] | undefined {
  if (resolveFaceSamplingMode(faceSampling) === undefined) return undefined
  return selectEventFaceCandidates(candidates, { signal }).map((selection) => selection.candidate)
}

export function selectAdaptiveFaceCandidates(
  candidates: Candidate[],
  {
    video,
    reachableDisplays,
    faceSampling,
    signal,
  }: {
    video: boolean
    reachableDisplays?: number
    faceSampling?: FaceSamplingMode
    signal?: AbortSignal
  },
): Candidate[] {
  validateReachableDisplays(reachableDisplays)
  const eventSelected = selectEventAdaptiveFaceCandidates({
    candidates,
    faceSampling,
    signal,
  })
  if (eventSelected !== undefined) return eventSelected

  // WHY: Deduplicate exact rendered copies before ranking so each inference result gets one priority slot.
  const ordered = exactDistinct(chronological(candidates))
  if (
    !video &&
    reachableDisplays !== undefined &&
    reachableDisplays <= ADAPTIVE_FACE_CANDIDATE_LIMIT
  ) {
    if (ordered.length > reachableDisplays)
      throw new Error('Reachable display count is inconsistent.')
    return ordered
  }

  // WHY: Priority picks first; later candidates only replace frames rejected by byte limits.
  const selected = selectFaceVideoCandidates(ordered, ADAPTIVE_FACE_LIMIT)
  const ranked = selectFaceVideoCandidates(ordered, ADAPTIVE_FACE_CANDIDATE_LIMIT)
  const pool = new Map<number, Candidate>()
  for (const candidate of [...selected, ...ranked]) pool.set(candidate.index, candidate)
  if (pool.size > ADAPTIVE_FACE_CANDIDATE_LIMIT)
    throw new Error('Adaptive face candidate pool exceeded its limit.')
  return [...pool.values()]
}
