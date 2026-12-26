import { POLICY } from './policy.js'
import type { Face } from './types.js'

const BURST_WINDOW_MS = 2000

export function quality(face: Face): number {
  const value = face.quality ?? 0
  return Number.isFinite(value) && value >= 0 && value <= 1 ? value : 0
}

export function isIndependent(left: Face, right: Face): boolean {
  if (left.fileId === right.fileId) return false
  const [leftHash, leftTimestamp] = left.evidenceKey?.split(':', 2) ?? []
  const [rightHash, rightTimestamp] = right.evidenceKey?.split(':', 2) ?? []
  if (leftHash && leftHash === rightHash) return false
  return !(
    leftTimestamp &&
    rightTimestamp &&
    Math.abs(Number(leftTimestamp) - Number(rightTimestamp)) <= BURST_WINDOW_MS
  )
}

export function isAnchor(face: Face): boolean {
  return !face.skipped && (face.confirmed || face.core === true)
}

function diversified(faces: Face[]): Face[] {
  const bySpace = new Map<string, Face[]>()
  const selected: Face[] = []
  for (const face of faces) {
    const group = bySpace.get(face.space) ?? []
    if (
      group.length === POLICY.representatives ||
      !group.every((other) => isIndependent(face, other))
    )
      continue
    group.push(face)
    bySpace.set(face.space, group)
    selected.push(face)
  }
  return selected
}

export function representatives(
  faces: readonly Face[],
  personId: string,
): { positive: Face[]; negative: Face[] } {
  const positive = faces.filter(
    (face) => face.personId === personId && isAnchor(face) && !face.rejected.includes(personId),
  )
  const negative = faces.filter((face) => face.rejected.includes(personId))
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
