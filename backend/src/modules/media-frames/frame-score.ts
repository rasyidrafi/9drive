import { clamp, measure, round, SPATIAL_GRID } from './frame-score-measure.js'
import type { Metrics } from './frame-score-measure.js'
import { commonCrop, isValidFrame, preview, RGB_CHANNELS, RGBA_CHANNELS } from './frame-score-preview.js'
import { maxSamples } from './timeline.js'
import type { Frame } from './types.js'

const DISTANCE_PRECISION = 1e12
const MIDPOINT = 0.5
const FRAME_WEIGHT = { representation: 0.35, sharpness: 0.25, detail: 0.20, exposure: 0.15, centrality: 0.05 }
const SIMILARITY = { histogram: 0.55, spatial: 0.45, spatialRange: 0.3, duplicateHistogram: 0.9, duplicateDistance: 0.04 }
const REPRESENTATION = { maxGroupWeight: 0.35, neutral: 0.5 }

type Candidate = { frame: Frame; metrics: Metrics; index: number; parent?: Candidate; similarity: Map<Candidate, number> }

function comparison(first: Metrics, second: Metrics): { similarity: number; duplicate: boolean } {
  let histogram = 0, difference = 0
  for (const [index, count] of first.histogram.entries()) histogram += Math.min(count, second.histogram.at(index) ?? 0)
  for (let offset = 0; offset < first.spatial.length; offset += RGBA_CHANNELS) {
    const alphaDifference = first.spatial[offset + RGB_CHANNELS] - second.spatial[offset + RGB_CHANNELS]
    for (let channel = 0; channel < RGB_CHANNELS; channel++) {
      const channelDifference = first.spatial[offset + channel] - second.spatial[offset + channel]
      // WHY: Black and white mattes expose different differences in transparent frames.
      difference += (Math.abs(channelDifference) + Math.abs(alphaDifference - channelDifference)) / 2
    }
  }
  difference /= SPATIAL_GRID * SPATIAL_GRID * RGB_CHANNELS
  return {
    similarity: round(SIMILARITY.histogram * histogram + SIMILARITY.spatial * clamp(1 - difference / SIMILARITY.spatialRange)),
    duplicate: histogram >= SIMILARITY.duplicateHistogram && difference <= SIMILARITY.duplicateDistance,
  }
}

// WHY: Voronoi intervals estimate temporal coverage without letting equal timestamps multiply it.
function timeWeights(candidates: Candidate[]): Map<number, number> {
  const counts = new Map<number, number>()
  for (const { frame: { time } } of candidates) counts.set(time, (counts.get(time) ?? 0) + 1)
  const times = [...counts.keys()].sort((first, second) => first - second)
  const weights = new Map<number, number>()
  for (const [index, time] of times.entries()) {
    const left = index ? (times[index - 1] + time) / 2 : 0
    const right = index + 1 < times.length ? (time + times[index + 1]) / 2 : 1
    weights.set(time, (right - left) / (counts.get(time) ?? 0))
  }
  return weights
}

function root(candidate: Candidate): Candidate {
  while (candidate.parent) candidate = candidate.parent
  return candidate
}

function compareEligible(eligible: Candidate[]): Map<Candidate, Candidate[]> {
  for (const [index, first] of eligible.entries()) for (const second of eligible.slice(index + 1)) {
    const result = comparison(first.metrics, second.metrics)
    first.similarity.set(second, result.similarity)
    second.similarity.set(first, result.similarity)
    const firstRoot = root(first), secondRoot = root(second)
    if (result.duplicate && firstRoot !== secondRoot) firstRoot.parent = secondRoot
  }
  const groups = new Map<Candidate, Candidate[]>()
  for (const candidate of eligible) {
    const key = root(candidate), members = groups.get(key) ?? []
    members.push(candidate)
    groups.set(key, members)
  }
  return groups
}

type Ranking = { groups: Map<Candidate, Candidate[]>; weights: Map<number, number>; allEmpty: boolean }

function representation(candidate: Candidate, { groups, weights }: Ranking): number {
  let weighted = 0, total = 0
  for (const members of groups.values()) {
    const others = members.filter(member => member !== candidate)
    if (!others.length) continue
    // WHY: A repeated title card or frozen overlay cannot dominate the timeline.
    const weight = Math.min(REPRESENTATION.maxGroupWeight, others.reduce((sum, member) => sum + (weights.get(member.frame.time) ?? 0), 0))
    const similarity = others.reduce((sum, member) => sum + (candidate.similarity.get(member) ?? 0), 0) / others.length
    weighted += weight * similarity
    total += weight
  }
  return round(total ? weighted / total : REPRESENTATION.neutral)
}

function scoreCandidate(candidate: Candidate, ranking: Ranking) {
  const { frame, metrics } = candidate
  const centrality = 1 - 2 * Math.abs(frame.time - MIDPOINT)
  const score = round(FRAME_WEIGHT.representation * representation(candidate, ranking) + FRAME_WEIGHT.sharpness * metrics.sharpness
    + FRAME_WEIGHT.detail * metrics.detail + FRAME_WEIGHT.exposure * metrics.exposure + FRAME_WEIGHT.centrality * centrality)
  // WHY: Symmetric decimal timestamps should tie despite binary rounding (e.g. 0.3 versus 0.7).
  const distance = Math.round(Math.abs(frame.time - MIDPOINT) * DISTANCE_PRECISION) / DISTANCE_PRECISION
  return { frame, group: root(candidate).index, score, distance, quality: ranking.allEmpty ? metrics.emptyQuality : 0 }
}

// WHY: Invalid samples are ignored, but a valid uniform frame must still be rankable.
export function rankFrames(frames: readonly Frame[]) {
  const validFrames = frames.filter(isValidFrame)
  if (!validFrames.length) throw new RangeError('No valid frame candidates')
  if (validFrames.length > maxSamples) throw new RangeError('Too many frame candidates')
  const previews = validFrames.map(preview)
  const crop = commonCrop(previews)
  const candidates = previews.map((sample, index): Candidate => ({
    frame: sample.frame, index, similarity: new Map(),
    metrics: measure(sample, crop ?? { left: 0, top: 0, right: sample.width, bottom: sample.height }),
  }))
  // WHY: Fall back to ranking every frame only when none are viable; no retries are needed.
  const viable = candidates.filter(({ metrics }) => !metrics.empty)
  const allEmpty = viable.length === 0
  const eligible = allEmpty ? candidates : viable
  const ranking = { weights: timeWeights(candidates), groups: compareEligible(eligible), allEmpty }
  return eligible.map(candidate => scoreCandidate(candidate, ranking))
    .sort((first, second) => second.quality - first.quality || second.score - first.score
      || first.distance - second.distance || first.frame.time - second.frame.time)
    .map(({ frame, group, score }) => ({ frame, group, score }))
}
