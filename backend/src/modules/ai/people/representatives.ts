import { peoplePolicy } from './policy.js'
import type { Face } from './types.js'

const BURST_WINDOW_MS = 2000

export function quality(face: Face): number {
  const value = face.quality ?? 0
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0
}

export function isIndependent(left: Face, right: Face): boolean {
  if (left.space !== right.space || left.fileId === right.fileId) return false
  const [leftHash, leftTimestamp] = left.evidenceKey?.split(':', 2) ?? []
  const [rightHash, rightTimestamp] = right.evidenceKey?.split(':', 2) ?? []
  if (leftHash && leftHash === rightHash) return false
  return !isSameBurst(leftTimestamp, rightTimestamp)
}

function isSameBurst(left: string | undefined, right: string | undefined): boolean {
  return left !== undefined && left !== '' && right !== undefined && right !== '' &&
    Math.abs(Number(left) - Number(right)) <= BURST_WINDOW_MS
}

export function hasVectorEvidence(face: Face): boolean {
  return face.ignored !== true && face.sampleIndex === undefined
}

export function isAnchor(face: Face): boolean {
  return hasVectorEvidence(face) && !face.skipped && (face.confirmed || face.core === true)
}

function diversified(faces: Face[]): Face[] {
  const selected: Face[] = []
  for (const face of faces) {
    if (
      selected.length === peoplePolicy(face.space).representatives ||
      !selected.every((other) => isIndependent(face, other))
    )
      continue
    selected.push(face)
  }
  return selected
}

export function representatives(
  faces: readonly Face[],
  personId: string,
): { positive: Face[]; negative: Face[] } {
  const eligible = faces.filter((face) => face.ignored !== true)
  const space = eligible.at(0)?.space
  if (eligible.some(face => face.space !== space)) return { positive: [], negative: [] }
  const positive = eligible.filter(
    (face) => face.personId === personId && isAnchor(face) && !face.rejected.includes(personId),
  )
  const negative = eligible.filter((face) => hasVectorEvidence(face) && face.rejected.includes(personId))
  const qualityOrder = (left: Face, right: Face) =>
    quality(right) - quality(left) || left.id.localeCompare(right.id)
  return {
    positive: diversified(
      positive.sort(
        (left, right) =>
          Number(right.confirmed) - Number(left.confirmed) || qualityOrder(left, right),
      ),
    ),
    negative: diversified(negative.sort(qualityOrder)),
  }
}
