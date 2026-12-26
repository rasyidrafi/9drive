import { cosine } from './people/match-evidence.js'

type Observation = { score: number; frameIndex: number; box: [number, number, number, number] }
type Region = Observation & { observations?: Observation[]; vector?: number[]; label?: string }
type Sample = { region: Region; observation: Observation }

const nearbyOverlap = 0.5
const movingOverlap = 0.3
const nearbySimilarity = 0.8
const movingSimilarity = 0.95

function overlap(left: Observation['box'], right: Observation['box']) {
  const width = Math.max(0, Math.min(left[2], right[2]) - Math.max(left[0], right[0]))
  const height = Math.max(0, Math.min(left[3], right[3]) - Math.max(left[1], right[1]))
  const area = (box: Observation['box']) => (box[2] - box[0]) * (box[3] - box[1])
  return width * height / (area(left) + area(right) - width * height)
}

// DESIGN: Presentation only; allow more motion with stronger visual evidence.
function continuous(left: Sample, right: Sample) {
  const iou = overlap(left.observation.box, right.observation.box)
  if (left.region.label !== undefined) return left.region.label === right.region.label && iou >= nearbyOverlap
  if (!left.region.vector || !right.region.vector) return false
  const similarity = cosine(left.region.vector, right.region.vector) ?? -1
  return (iou >= nearbyOverlap && similarity >= nearbySimilarity) || (iou >= movingOverlap && similarity >= movingSimilarity)
}

function uniqueNeighbor(sample: Sample, candidates: Sample[]) {
  const matches = candidates.filter(candidate => continuous(sample, candidate))
  return matches.length === 1 ? matches[0] : undefined
}

function samplesByFrame(regions: Region[]) {
  const frames = new Map<number, Sample[]>()
  for (const region of regions) {
    for (const observation of region.observations ?? [region]) {
      const samples = frames.get(observation.frameIndex) ?? []
      samples.push({ region, observation })
      frames.set(observation.frameIndex, samples)
    }
  }
  return frames
}

// WHY: Representatives can already cover nonconsecutive frames, so check both entire tracks.
function joinTracks(tracks: Map<Region, Set<Region>>, pair: [Region, Region]) {
  const left = tracks.get(pair[0])
  const right = tracks.get(pair[1])
  if (!left || !right || left === right) return
  const combined = [...left, ...right]
  if ([...samplesByFrame(combined).values()].some(samples => samples.length > 1)) return
  for (const region of right) {
    left.add(region)
    tracks.set(region, left)
  }
}

type SampleTimes = readonly { timestampMs: number }[]

export function displayTracks(regions: Region[], samples: SampleTimes) {
  const frames = samplesByFrame(regions)
  if ([...frames.keys()].some(index => !samples.at(index))) return null
  const tracks = new Map(regions.map(region => [region, new Set([region])]))
  for (const frame of [...frames.keys()].sort((left, right) => left - right)) {
    const before = frames.get(frame) ?? []
    const after = frames.get(frame + 1) ?? []
    for (const sample of before) {
      const next = uniqueNeighbor(sample, after)
      if (!next || uniqueNeighbor(next, before) !== sample) continue
      joinTracks(tracks, [sample.region, next.region])
    }
  }
  return [...new Set(tracks.values())].map(track => summarizeTrack(track, samples))
}

function summarizeTrack(track: Set<Region>, samples: SampleTimes) {
  const regions = [...track]
  const best = regions.reduce((peak, row) => row.score > peak.score ? row : peak)
  const frames = regions
    .flatMap((region) => region.observations ?? [region])
    .map(({ frameIndex, score, box }) => ({ frameIndex, score, box, timestampMs: samples.at(frameIndex)?.timestampMs }))
    .sort((left, right) => left.frameIndex - right.frameIndex)
  return {
    box: { label: best.label ?? 'Face', box: best.box, score: best.score },
    isFace: best.vector !== undefined,
    frames,
  }
}
