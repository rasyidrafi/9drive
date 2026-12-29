import { createHash } from 'node:crypto'
import type { Frame } from '../media-frames/sample.js'

export type FaceFrameCandidate = { original: Frame; preview: Frame; index: number }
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
const ADAPTIVE_FACE_LIMIT = 8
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

export function selectAdaptiveFaceCandidates(
  candidates: Candidate[],
  { video, reachableDisplays }: { video: boolean; reachableDisplays?: number },
): Candidate[] {
  if (
    reachableDisplays !== undefined &&
    (!Number.isSafeInteger(reachableDisplays) || reachableDisplays < 0)
  ) {
    throw new Error('Invalid reachable display count.')
  }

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

  // WHY: Keep the existing eight-frame priority; later candidates only replace frames rejected by byte limits.
  const selected = selectFaceVideoCandidates(ordered, ADAPTIVE_FACE_LIMIT)
  const ranked = selectFaceVideoCandidates(ordered, ADAPTIVE_FACE_CANDIDATE_LIMIT)
  const pool = new Map<number, Candidate>()
  for (const candidate of [...selected, ...ranked]) pool.set(candidate.index, candidate)
  if (pool.size > ADAPTIVE_FACE_CANDIDATE_LIMIT)
    throw new Error('Adaptive face candidate pool exceeded its limit.')
  return [...pool.values()]
}
