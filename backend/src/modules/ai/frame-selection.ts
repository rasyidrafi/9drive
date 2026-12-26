import sharp from 'sharp'
import { rankFrames } from '../media-frames/frame-score.js'
import type { Frame } from '../media-frames/sample.js'
import { selectFaceVideoCandidates } from './frame-face-selection.js'
import { MAX_INPUT_FRAMES } from './input-rendition.js'

const RANKING_EDGE = 384
const MAX_MEAN_CHANNEL_DIFFERENCE = 2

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
  return { rgba: data, width: info.width, height: info.height, time: frame.time, timestampMs: frame.timestampMs }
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

async function encodeCandidates(selected: Candidate[], signal: AbortSignal): Promise<SelectedFrame[]> {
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

export async function selectFrames(
  frames: Frame[],
  { task, video, signal, singleFrame = false }: {
    task: string
    video: boolean
    signal: AbortSignal
    singleFrame?: boolean
  },
): Promise<SelectedFrame[]> {
  const candidates = await prepareCandidates(frames, signal)
  const limit = singleFrame || task === 'image.caption' ? 1 : MAX_INPUT_FRAMES
  const selected = video && task === 'face.analysis'
    ? selectFaceVideoCandidates(candidates, limit)
    : chooseCandidates(candidates, { video, exact: task === 'image.ocr', limit })
  return await encodeCandidates(selected, signal)
}
