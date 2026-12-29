import { peoplePolicy } from './policy.js'
import { coVisible, cosine, isCoreCandidate } from './match-evidence.js'
import { hasVectorEvidence, isAnchor, isIndependent, quality } from './representatives.js'
import type { Face } from './types.js'

export { cosine }

type Entry = { face: Face; score: number }

export function reciprocalEndpoints<T extends Entry>(entries: readonly T[], target: Face): T[] {
  if (!hasVectorEvidence(target) || !isCoreCandidate(target)) return []
  return entries.filter(({ face, score }) =>
    hasVectorEvidence(face) && face.space === target.space && score >= peoplePolicy(target.space).create &&
    isCoreCandidate(face) && isIndependent(face, target))
}

function roles(face: Face) {
  const keys = face.rejected.map((id) => ['negative', id])
  if (face.personId !== null && isAnchor(face)) keys.push(['anchor', face.personId, String(face.confirmed)])
  return keys
}

export function diverseEvidence<T extends Entry>(entries: readonly T[], origin: Face): T[] {
  const seen = new Set<string>()
  const unassigned = new Map<string, Face[]>()
  return entries.filter(({ face }) => {
    if (!hasVectorEvidence(face) || face.space !== origin.space) return false
    let distinct = isIndependent(origin, face) && addUnassigned(unassigned, face)
    for (const key of roles(face)) {
      const tag = JSON.stringify([...key, evidenceSource(face)])
      if (seen.has(tag)) continue
      seen.add(tag)
      distinct = true
    }
    return distinct
  })
}

function addUnassigned(sources: Map<string, Face[]>, face: Face) {
  if (face.personId !== null || face.confirmed || face.skipped || quality(face) < peoplePolicy(face.space).minimumQuality) return false
  const key = evidenceSource(face)
  const current = sources.get(key) ?? []
  if (current.length > 0 && !current.some((other) => coVisible(face, other))) return false
  current.push(face)
  sources.set(key, current)
  return true
}

function evidenceSource({ evidenceKey, fileId }: Face) {
  return evidenceKey !== undefined && evidenceKey !== '' ? evidenceKey : fileId
}
