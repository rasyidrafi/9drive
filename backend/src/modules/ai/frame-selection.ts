import sharp from 'sharp'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { rankFrames } from '../media-frames/frame-score.js'
import type { Frame } from '../media-frames/sample.js'
import {
  FACE_EVENT_SAMPLING_MODE,
  resolveFaceSamplingMode,
  selectAdaptiveFaceCandidates,
  selectEventFaceCandidates,
  selectFaceVideoCandidates,
  type EventFaceSelection,
} from './frame-face-selection.js'
import {
  type EncodedFaceCandidate,
  fitAdaptiveFaceCandidates,
  MAX_ADAPTIVE_FACE_CANDIDATES,
  MAX_FACE_FRAME_BYTES,
} from './frame-wire.js'
import { MAX_INPUT_FRAMES } from './input-rendition.js'
import type { FaceSamplingMode } from '../media-frames/types.js'

const RANKING_EDGE = 384
const MAX_MEAN_CHANNEL_DIFFERENCE = 2
const MAX_FACE_DELIVERY_FRAMES = 12

function pixels(frame: Frame) {
  return sharp(frame.rgba, { raw: { width: frame.width, height: frame.height, channels: 4 } })
}

async function preview(frame: Frame): Promise<Frame> {
  if (Math.max(frame.width, frame.height) <= RANKING_EDGE) return frame
  const { data, info } = await pixels(frame)
    .resize(RANKING_EDGE, RANKING_EDGE, { fit: 'inside' })
    .raw()
    .timeout({ seconds: 5 })
    .toBuffer({ resolveWithObject: true })
  return {
    rgba: data,
    width: info.width,
    height: info.height,
    time: frame.time,
    timestampMs: frame.timestampMs,
  }
}

/* WHY: Compare colour as well as luminance. For OCR retain even local edits (a
 * changed digit may be invisible in the ranking preview). */
function duplicate({ left, right }: { left: Frame; right: Frame }, exact: boolean) {
  if (left.width !== right.width || left.height !== right.height) return false
  if (exact) return left.rgba.equals(right.rgba)
  let difference = 0
  const limit = left.rgba.length * MAX_MEAN_CHANNEL_DIFFERENCE
  for (const [offset, value] of left.rgba.entries()) {
    difference += Math.abs(value - (right.rgba.at(offset) ?? NaN))
    if (difference > limit) return false
  }
  return true
}

type Candidate = { original: Frame; preview: Frame; index: number }

async function prepareCandidates(frames: Frame[], signal: AbortSignal): Promise<Candidate[]> {
  const candidates: Candidate[] = []
  for (const [index, frame] of frames.entries()) {
    signal.throwIfAborted()
    candidates.push({ original: frame, preview: await preview(frame), index })
  }
  return candidates
}

function rankedCandidates(candidates: Candidate[]): Candidate[] {
  const firstByPreview = new Map<Frame, Candidate>()
  for (const candidate of candidates) {
    if (!firstByPreview.has(candidate.preview)) firstByPreview.set(candidate.preview, candidate)
  }
  return rankFrames(candidates.map((candidate) => candidate.preview)).map(({ frame }) => {
    const candidate = firstByPreview.get(frame)
    if (candidate === undefined) throw new Error('Ranked frame does not match a sample')
    return candidate
  })
}

type SelectionOptions = { video: boolean; exact: boolean; limit: number }

function chooseCandidates(
  candidates: Candidate[],
  { video, exact, limit }: SelectionOptions,
): Candidate[] {
  // WHY: Video starts at the first sample and favours coverage, not poster appeal.
  const order = video ? candidates : rankedCandidates(candidates)
  const selected: Candidate[] = []
  const last = candidates.at(-1)
  if (last === undefined) throw new Error('Cannot select from empty frames')
  const span = last.original.time - candidates[0].original.time
  const distance = (left: Candidate, right: Candidate) =>
    span > 0
      ? Math.abs(left.original.time - right.original.time) / span
      : Math.abs(left.index - right.index) / candidates.length
  const comparisonFrame = (candidate: Candidate) => (exact ? candidate.original : candidate.preview)
  const score = (candidate: Candidate, rank: number) => {
    const left = comparisonFrame(candidate)
    if (selected.some((prior) => duplicate({ left, right: comparisonFrame(prior) }, exact)))
      return -Infinity
    const spacing = selected.length
      ? Math.min(...selected.map((prior) => distance(candidate, prior)))
      : 0
    return spacing - (video ? 0 : rank / (2 * candidates.length))
  }
  while (selected.length < limit) {
    const best = bestCandidate(order, score)
    if (best === undefined) break
    selected.push(best)
  }
  return selected
}

function bestCandidate(
  order: Candidate[],
  score: (candidate: Candidate, rank: number) => number,
): Candidate | undefined {
  let best: Candidate | undefined
  let bestScore = -Infinity
  for (const [rank, candidate] of order.entries()) {
    const value = score(candidate, rank)
    if (value > bestScore) {
      best = candidate
      bestScore = value
    }
  }
  return best
}

export type SelectedFrame = { encoded: Buffer; timestampMs: number }

type EncodedCandidate = SelectedFrame & { index: number }

async function encodeCandidates(
  selected: Candidate[],
  signal: AbortSignal,
): Promise<SelectedFrame[]> {
  const encoded: EncodedCandidate[] = []
  for (const { original, index } of selected.sort((left, right) => left.index - right.index)) {
    signal.throwIfAborted()
    const bytes = await pixels(original).webp({ quality: 75 }).timeout({ seconds: 5 }).toBuffer()
    // WHY: Identical canvases collapse to the earliest presentation, matching frameIndex semantics.
    if (!encoded.some((frame) => frame.encoded.equals(bytes)))
      encoded.push({ encoded: bytes, timestampMs: original.timestampMs, index })
  }
  // WHY: Delivered order is presentation order, so frameIndex seeks chronologically.
  return encoded
    .sort((left, right) => left.timestampMs - right.timestampMs || left.index - right.index)
    .map(({ encoded: bytes, timestampMs }) => ({ encoded: bytes, timestampMs }))
}

async function encodeAdaptiveCandidates(
  selected: Candidate[],
  {
    signal,
    maxFrames,
    timelineStartMs,
    timelineEndMs,
  }: {
    signal: AbortSignal
    maxFrames: number
    timelineStartMs: number
    timelineEndMs: number
  },
): Promise<SelectedFrame[]> {
  const encoded: EncodedFaceCandidate[] = []
  for (const [priority, { original, index }] of selected.entries()) {
    signal.throwIfAborted()
    let bytes = await pixels(original).webp({ quality: 75 }).timeout({ seconds: 5 }).toBuffer()
    if (bytes.length > MAX_FACE_FRAME_BYTES) {
      signal.throwIfAborted()
      bytes = await pixels(original).webp({ quality: 60 }).timeout({ seconds: 5 }).toBuffer()
    }
    if (bytes.length > MAX_FACE_FRAME_BYTES) continue
    encoded.push({ encoded: bytes, timestampMs: original.timestampMs, index, priority })
    if (encoded.length < maxFrames) continue

    const fitted = fitAdaptiveFaceCandidates(encoded, { maxFrames, timelineStartMs, timelineEndMs })
    if (fitted.length === maxFrames) {
      return fitted.map(({ encoded: fittedBytes, timestampMs }) => ({
        encoded: fittedBytes,
        timestampMs,
      }))
    }
  }

  const fitted = fitAdaptiveFaceCandidates(encoded, { maxFrames, timelineStartMs, timelineEndMs })
  return fitted.map(({ encoded: bytes, timestampMs }) => ({ encoded: bytes, timestampMs }))
}

function sortEventSelections(selected: readonly EventFaceSelection[]): EventFaceSelection[] {
  return [...selected].sort(
    (left, right) =>
      left.metadata.timestampMs - right.metadata.timestampMs ||
      left.metadata.ordinal - right.metadata.ordinal ||
      left.candidate.index - right.candidate.index,
  )
}

async function encodeEventFrame(original: Frame, signal: AbortSignal): Promise<Buffer | undefined> {
  signal.throwIfAborted()
  let bytes = await pixels(original).webp({ quality: 75 }).timeout({ seconds: 5 }).toBuffer()
  if (bytes.length > MAX_FACE_FRAME_BYTES) {
    signal.throwIfAborted()
    bytes = await pixels(original).webp({ quality: 60 }).timeout({ seconds: 5 }).toBuffer()
  }
  return bytes.length > MAX_FACE_FRAME_BYTES ? undefined : bytes
}

function isAllowedEventByteDuplicate(
  entry: EventFaceSelection,
  duplicates: readonly EncodedFaceCandidate[],
): boolean {
  if (duplicates.length === 0) return true
  const matchedIndex = entry.matched?.index ?? null
  if (!entry.genuineAba || matchedIndex === null) return false
  return duplicates.every((frame) => frame.index === matchedIndex)
}

function encodedEventCandidate(
  entry: EventFaceSelection,
  bytes: Buffer,
): EncodedFaceCandidate {
  const metadata = entry.metadata
  return {
    encoded: bytes,
    timestampMs: metadata.timestampMs,
    index: entry.candidate.index,
    priority: entry.fallbackRank,
    ordinal: metadata.ordinal,
    segmentId: metadata.segmentId,
    eventId: metadata.eventId,
    stateId: metadata.stateId,
    importance: metadata.importance,
    quality: metadata.quality,
    allocationScore: entry.allocationScore,
    fallbackPriority: entry.fallbackPriority,
    aba: entry.genuineAba,
    matchedEventId: metadata.matchedEventId,
    matchedStateId: metadata.matchedStateId,
    matchedTimestampMs: metadata.matchedTimestampMs,
    matchedOrdinal: metadata.matchedOrdinal,
    interveningEventId: metadata.interveningEventId,
    interveningStateId: metadata.interveningStateId,
    matchedCandidateIndex: entry.matched?.index ?? null,
    witnessCandidateIndex: entry.witness?.index ?? null,
    descriptor: metadata.descriptor,
  }
}

async function encodeEventCandidates(
  selected: EventFaceSelection[],
  {
    signal,
    maxFrames,
    timelineStartMs,
    timelineEndMs,
  }: {
    signal: AbortSignal
    maxFrames: number
    timelineStartMs: number
    timelineEndMs: number
  },
): Promise<SelectedFrame[]> {
  const ordered = sortEventSelections(selected)
  if (ordered.length > MAX_ADAPTIVE_FACE_CANDIDATES)
    throw new Error('Too many adaptive face candidates.')
  const encoded: EncodedFaceCandidate[] = []
  for (const entry of ordered) {
    const bytes = await encodeEventFrame(entry.candidate.original, signal)
    if (bytes === undefined) continue
    // WHY: Exact WebP bytes collapse to one priority slot, except a genuine ABA return.
    const duplicates = encoded.filter((frame) => frame.encoded.equals(bytes))
    if (!isAllowedEventByteDuplicate(entry, duplicates)) continue
    encoded.push(encodedEventCandidate(entry, bytes))
  }
  signal.throwIfAborted()
  if (encoded.length > MAX_ADAPTIVE_FACE_CANDIDATES)
    throw new Error('Too many adaptive face candidates.')
  const fitted = fitAdaptiveFaceCandidates(encoded, {
    maxFrames,
    timelineStartMs,
    timelineEndMs,
    faceSampling: FACE_EVENT_SAMPLING_MODE,
    signal,
  })
  return fitted.map(({ encoded: fittedBytes, timestampMs }) => ({
    encoded: fittedBytes,
    timestampMs,
  }))
}

async function selectEventFrames(
  candidates: Candidate[],
  { signal, reachableDisplays }: { signal: AbortSignal; reachableDisplays?: number },
): Promise<SelectedFrame[]> {
  if (
    reachableDisplays !== undefined &&
    (!Number.isSafeInteger(reachableDisplays) || reachableDisplays < 0)
  )
    throw new Error('Invalid reachable display count.')
  const selected = selectEventFaceCandidates(candidates, { signal })
  if (!selected.length)
    throw new HttpError(HTTP.BAD_GATEWAY, 'AI_INPUT_UNAVAILABLE', 'Could not retrieve image.')
  const times = candidates.map(({ original }) => original.timestampMs)
  return await encodeEventCandidates(selected, {
    signal,
    maxFrames: MAX_ADAPTIVE_FACE_CANDIDATES,
    timelineStartMs: Math.min(...times),
    timelineEndMs: Math.max(...times),
  })
}

async function selectEventSamplingFrames(
  frames: Frame[],
  {
    task,
    singleFrame,
    adaptiveFace,
    reachableDisplays,
    signal,
  }: {
    task: string
    singleFrame: boolean
    adaptiveFace?: boolean
    reachableDisplays?: number
    signal: AbortSignal
  },
): Promise<SelectedFrame[]> {
  signal.throwIfAborted()
  if (frames.length > MAX_ADAPTIVE_FACE_CANDIDATES)
    throw new Error('Too many adaptive face candidates.')
  if (task !== 'face.analysis' || singleFrame || adaptiveFace !== true)
    throw new Error('Event face sampling requires multi-frame adaptive face analysis.')
  if (!frames.length)
    throw new HttpError(HTTP.BAD_GATEWAY, 'AI_INPUT_UNAVAILABLE', 'Could not retrieve image.')
  const eventCandidates = frames.map((original, index) => ({
    original,
    preview: original,
    index,
  }))
  return await selectEventFrames(eventCandidates, { signal, reachableDisplays })
}

async function selectAdaptiveFrames(
  candidates: Candidate[],
  {
    video,
    signal,
    reachableDisplays,
  }: {
    video: boolean
    signal: AbortSignal
    reachableDisplays?: number
  },
): Promise<SelectedFrame[]> {
  if (!candidates.length)
    throw new HttpError(HTTP.BAD_GATEWAY, 'AI_INPUT_UNAVAILABLE', 'Could not retrieve image.')
  const selected = selectAdaptiveFaceCandidates(candidates, { video, reachableDisplays })
  const shortAnimation =
    !video && reachableDisplays !== undefined && reachableDisplays <= MAX_ADAPTIVE_FACE_CANDIDATES
  const maxFrames = shortAnimation ? selected.length : MAX_FACE_DELIVERY_FRAMES
  const times = candidates.map(({ original }) => original.timestampMs)
  return await encodeAdaptiveCandidates(selected, {
    signal,
    maxFrames,
    timelineStartMs: Math.min(...times),
    timelineEndMs: Math.max(...times),
  })
}

export async function selectFrames(
  frames: Frame[],
  {
    task,
    video,
    signal,
    singleFrame = false,
    adaptiveFace,
    reachableDisplays,
    faceSampling,
  }: {
    task: string
    video: boolean
    signal: AbortSignal
    singleFrame?: boolean
    adaptiveFace?: boolean
    reachableDisplays?: number
    faceSampling?: FaceSamplingMode
  },
): Promise<SelectedFrame[]> {
  if (resolveFaceSamplingMode(faceSampling) !== undefined) {
    return await selectEventSamplingFrames(frames, {
      task,
      singleFrame,
      adaptiveFace,
      reachableDisplays,
      signal,
    })
  }
  const candidates = await prepareCandidates(frames, signal)
  if (task === 'face.analysis' && !singleFrame) {
    if (!adaptiveFace) throw new Error('Adaptive face mode required.')
    return await selectAdaptiveFrames(candidates, {
      video,
      signal,
      reachableDisplays,
    })
  }
  const limit = singleFrame || task === 'image.caption' ? 1 : MAX_INPUT_FRAMES
  const selected = video && task === 'face.analysis'
    ? selectFaceVideoCandidates(candidates, 1)
    : chooseCandidates(candidates, { video, exact: task === 'image.ocr', limit })
  return await encodeCandidates(selected, signal)
}
