import { getProfile } from '../profile-catalog.js'
import { matchingVector, peoplePolicy } from './policy.js'
import { hasVectorEvidence, isAnchor, isIndependent, quality, representatives } from './representatives.js'
import type { Book, Face, Person } from './types.js'

export function cosine(left: readonly number[], right: readonly number[]): number | null {
  if (left.length !== right.length || left.length === 0) return null
  let dot = 0
  let normLeft = 0
  let normRight = 0
  for (let index = 0; index < left.length; index++) {
    const leftValue = left.at(index)
    const rightValue = right.at(index)
    if (leftValue === undefined || rightValue === undefined) return null
    dot += leftValue * rightValue
    normLeft += leftValue * leftValue
    normRight += rightValue * rightValue
  }
  const value = dot / (Math.sqrt(normLeft) * Math.sqrt(normRight))
  return Number.isFinite(value) ? Math.min(1, Math.max(-1, value)) : null
}

export function getFace(faces: Book['faces'], id: string): Face | undefined {
  if (!Object.hasOwn(faces, id)) return
  const face = Reflect.get(faces, id) as Face | undefined
  return face?.id === id ? face : undefined
}

export function getPerson(people: Book['people'], id: string): Person | undefined {
  if (!Object.hasOwn(people, id)) return
  const person = Reflect.get(people, id) as Person | undefined
  return person?.id === id ? person : undefined
}

export function coVisible(left: Face, right: Face): boolean {
  if (left.space !== right.space || left.id === right.id || left.fileId !== right.fileId) return false
  const leftFrames = left.frames ?? []
  const rightFrames = right.frames ?? []
  if (leftFrames.length === 0 || rightFrames.length === 0) return true
  return leftFrames.some((frame) => rightFrames.includes(frame))
}

export type MatchInput = {
  target: string
  expanded?: ReadonlySet<string>
  vectors: ReadonlyMap<string, number[]>
  candidates: ReadonlySet<string>
  complete: boolean
}

export type Evidence = {
  expanded: ReadonlySet<string>
  pool: Face[]
  groups: Map<string, Group>
  similarity: (left: Face, right: Face) => number
}

type Group = ReturnType<typeof representatives> & { members: Face[] }

function relevant(face: Face): boolean {
  return !face.ignored && (face.rejected.length > 0 || (!face.skipped && (face.personId !== null || !face.confirmed)))
}

function referencesByGroup(faces: readonly Face[], ids: ReadonlySet<string>): Map<string, Face[]> {
  const groups = new Map<string, Face[]>()
  for (const id of ids) groups.set(id, [])
  for (const face of faces) {
    if (face.ignored) continue
    if (face.personId !== null) groups.get(face.personId)?.push(face)
    for (const id of face.rejected) if (id !== face.personId) groups.get(id)?.push(face)
  }
  return groups
}

function groupsFor(faces: readonly Face[], pool: readonly Face[]): Map<string, Group> {
  const ids = new Set(pool.flatMap((face) => (face.personId === null ? [] : [face.personId])))
  const groups = new Map<string, Group>()
  for (const [id, group] of referencesByGroup(faces, ids)) {
    const { positive, negative } = representatives(group, id)
    // WHY: A nearby explicit rejection is relevant even when absent from the sampled references.
    const negatives = new Set([...negative, ...pool.filter((ref) => ref.rejected.includes(id))])
    groups.set(id, {
      positive,
      negative: [...negatives],
      members: group.filter((face) => face.personId === id),
    })
  }
  return groups
}

function exactSimilarity(vectors: ReadonlyMap<string, number[]>) {
  const cache = new Map<string, Map<string, number>>()
  return (left: Face, right: Face): number => {
    if (left.space !== right.space) return -1
    const [first, second] = left.id < right.id ? [left.id, right.id] : [right.id, left.id]
    const row = cache.get(first) ?? new Map<string, number>()
    const stored = row.get(second)
    if (stored !== undefined) return stored
    const leftVector = vectors.get(first)
    const rightVector = vectors.get(second)
    const score = leftVector && rightVector ? (cosine(leftVector, rightVector) ?? -1) : -1
    row.set(second, score)
    cache.set(first, row)
    return score
  }
}

function candidatePool(
  book: Book,
  { target, candidates }: { target: Face; candidates: ReadonlySet<string> },
): Face[] | undefined {
  const pool = [target]
  for (const id of candidates) {
    if (id === target.id) continue
    const face = getFace(book.faces, id)
    if (!face || face.space !== target.space) return
    if (!hasVectorEvidence(face) || !relevant(face)) continue
    pool.push(face)
  }
  return pool
}

function referenceVectors(
  refs: readonly Face[],
  { source, dimension }: { source: MatchInput['vectors']; dimension: number },
): Map<string, number[]> | undefined {
  const vectors = new Map<string, number[]>()
  for (const face of refs) {
    if (vectors.has(face.id)) continue
    const vector = source.get(face.id)
    if (!matchingVector(vector, dimension)) return
    vectors.set(face.id, vector)
  }
  return vectors
}

export function collectEvidence(
  book: Book,
  { target, input }: { target: Face; input: MatchInput },
): Evidence | undefined {
  if (!input.complete || !hasVectorEvidence(target)) return
  const profile = getProfile(target.space)
  if (profile?.task !== 'face.analysis') return
  const pool = candidatePool(book, { target, candidates: input.candidates })
  if (!pool) return
  const groups = groupsFor(
    Object.values(book.faces).filter((face) => face.space === target.space),
    pool,
  )
  const direct = [...groups.values()].flatMap(({ positive, negative }) => [
    ...positive,
    ...negative,
  ])
  const vectors = referenceVectors([...pool, ...direct], { source: input.vectors, dimension: profile.dimension })
  if (!vectors) return
  return { pool, groups, expanded: input.expanded ?? input.candidates, similarity: exactSimilarity(vectors) }
}

export type PersonScore = {
  person: Person
  strongest: number
  support: number
  negative: number
}

export function hasConflict(face: Face, members: readonly Face[]): boolean {
  return members.some(
    (member) => !member.ignored && member.personId !== null && !member.skipped && coVisible(face, member),
  )
}

function possibleDestination(
  book: Book,
  { face, person }: { face: Face; person: Person },
): boolean {
  if (face.rejected.includes(person.id)) return false
  if (face.personId === null || face.personId === person.id) return true
  const incumbent = getPerson(book.people, face.personId)
  return !person.separated?.includes(face.personId) && !incumbent?.separated?.includes(person.id)
}

function scoreGroup(
  evidence: Evidence,
  { face, person, group }: { face: Face; person: Person; group: Group },
): PersonScore | undefined {
  const { positive, negative } = group
  const scores = positive
    .filter((ref) => isIndependent(face, ref))
    .map((ref) => evidence.similarity(face, ref))
    .sort((left, right) => right - left)
  const strongest = scores.at(0)
  if (strongest === undefined) return
  const support = scores.at(quality(face) >= peoplePolicy(face.space).coreQuality ? 1 : 2) ?? -1
  let strongestNegative = -1
  for (const ref of negative)
    strongestNegative = Math.max(strongestNegative, evidence.similarity(face, ref))
  return { person, strongest, support, negative: strongestNegative }
}

export function scorePeople(
  book: Book,
  { face, evidence }: { face: Face; evidence: Evidence },
): PersonScore[] {
  const scores: PersonScore[] = []
  for (const [id, group] of evidence.groups) {
    const person = getPerson(book.people, id)
    if (!person || !possibleDestination(book, { face, person })) continue
    if (hasConflict(face, group.members)) continue
    const score = scoreGroup(evidence, { face, person, group })
    if (score) scores.push(score)
  }
  return scores.sort(
    (left, right) =>
      right.strongest - left.strongest || left.person.id.localeCompare(right.person.id),
  )
}

export function isCoreCandidate(face: Face): boolean {
  return (
    hasVectorEvidence(face) &&
    !face.skipped &&
    !isAnchor(face) &&
    face.personId === null &&
    quality(face) >= peoplePolicy(face.space).coreQuality
  )
}
