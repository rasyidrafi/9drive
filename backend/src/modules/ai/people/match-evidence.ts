import type { Book, Calibration, Face, Person } from './types.js'

export type CandidateEntry = { face: Face; similarity: number }
export type ScoredPerson = {
  person: Person
  positive: number
  sameFileConflict: boolean
  negativeDominated: boolean
  negativeClear: boolean
}

function validNorms({
  dot,
  normLeft,
  normRight,
}: {
  dot: number
  normLeft: number
  normRight: number
}): boolean {
  return (
    Number.isFinite(dot) &&
    Number.isFinite(normLeft) &&
    Number.isFinite(normRight) &&
    normLeft > 0 &&
    normRight > 0
  )
}

export function cosine(left: readonly number[], right: readonly number[]): number | null {
  if (left.length !== right.length || left.length === 0) return null
  let dot = 0
  let normLeft = 0
  let normRight = 0
  for (let index = 0; index < left.length; index++) {
    const leftValue = left.at(index)
    const rightValue = right.at(index)
    if (typeof leftValue !== 'number' || typeof rightValue !== 'number') return null
    if (!Number.isFinite(leftValue) || !Number.isFinite(rightValue)) return null
    dot += leftValue * rightValue
    normLeft += leftValue * leftValue
    normRight += rightValue * rightValue
  }
  if (!validNorms({ dot, normLeft, normRight })) return null
  const value = dot / (Math.sqrt(normLeft) * Math.sqrt(normRight))
  if (!Number.isFinite(value)) return null
  return Math.min(1, Math.max(-1, value))
}

export function isUsableVector(vector: readonly number[]): boolean {
  return cosine(vector, vector) !== null
}

export function getFace(faces: Partial<Book['faces']>, faceId: string): Face | undefined {
  const stored = Reflect.get(faces, faceId)
  return stored?.id === faceId ? stored : undefined
}

export function collectCandidates(
  book: Book,
  {
    target,
    targetVector,
    vectors,
    candidates,
  }: {
    target: Face
    targetVector: number[]
    vectors: ReadonlyMap<string, number[]>
    candidates: ReadonlySet<string>
  },
): CandidateEntry[] {
  const entries: CandidateEntry[] = []
  for (const id of candidates) {
    if (id === target.id) continue
    const face = getFace(book.faces, id)
    if (!face || face.space !== target.space) continue
    const vector = vectors.get(id)
    if (!vector) continue
    const similarity = cosine(targetVector, vector)
    if (similarity !== null) entries.push({ face, similarity })
  }
  return entries
}

function isEligiblePartner(face: Face, target: Face): boolean {
  return (
    face.personId === null &&
    !face.confirmed &&
    !face.skipped &&
    !Boolean(face.suggestion) &&
    face.fileId !== target.fileId
  )
}

export function strongestPartner(
  entries: readonly CandidateEntry[],
  target: Face,
): CandidateEntry | undefined {
  let partner: CandidateEntry | undefined
  for (const entry of entries) {
    if (!isEligiblePartner(entry.face, target)) continue
    if (
      !partner ||
      entry.similarity > partner.similarity ||
      (entry.similarity === partner.similarity && entry.face.id < partner.face.id)
    )
      partner = entry
  }
  return partner
}

export function inspectMembership(
  book: Book,
  { target, candidates }: { target: Face; candidates: ReadonlySet<string> },
) {
  const incomplete = new Set<string>()
  const sameFileConflicts = new Set<string>()
  for (const face of Object.values(book.faces)) {
    if (face.space !== target.space || face.id === target.id) continue
    if (
      face.personId !== null &&
      Boolean(face.personId) &&
      !candidates.has(face.id) &&
      !face.skipped
    )
      incomplete.add(face.personId)
    if (face.fileId === target.fileId && face.personId !== null)
      sameFileConflicts.add(face.personId)
  }
  return { incomplete, sameFileConflicts }
}

function raise(map: Map<string, number>, { key, value }: { key: string; value: number }) {
  const current = map.get(key)
  if (current === undefined || value > current) map.set(key, value)
}

function collectEvidence(entries: readonly CandidateEntry[], target: Face) {
  const trustedPositive = new Map<string, number>()
  const automaticPositive = new Map<string, number>()
  const strongestNegative = new Map<string, number>()
  for (const { face, similarity } of entries) {
    // WHY: A skip is no identity decision and supplies neither positive nor negative evidence.
    if (face.skipped) continue
    if (face.personId !== null && face.fileId !== target.fileId) {
      if (face.confirmed) raise(trustedPositive, { key: face.personId, value: similarity })
      else
        automaticPositive.set(
          face.personId,
          Math.min(automaticPositive.get(face.personId) ?? 1, similarity),
        )
    }
    for (const rejectedPersonId of face.rejected)
      raise(strongestNegative, { key: rejectedPersonId, value: similarity })
  }
  return { trustedPositive, automaticPositive, strongestNegative }
}

export function scorePeople(
  book: Book,
  {
    entries,
    target,
    membership,
    rejected,
    calibration,
  }: {
    entries: CandidateEntry[]
    target: Face
    membership: ReturnType<typeof inspectMembership>
    rejected: ReadonlySet<string>
    calibration: Calibration
  },
): ScoredPerson[] {
  const { trustedPositive, automaticPositive, strongestNegative } = collectEvidence(entries, target)
  const scored: ScoredPerson[] = []
  for (const person of Object.values(book.people)) {
    if (rejected.has(person.id)) continue
    // WHY: Confirmed anchors take precedence. Otherwise require complete linkage, not a transitive chain.
    const positive =
      trustedPositive.get(person.id) ??
      (membership.incomplete.has(person.id) ? undefined : automaticPositive.get(person.id))
    if (positive === undefined) continue
    const negative = strongestNegative.get(person.id)
    // WHY: Negative evidence can suppress a win but never identify somebody else.
    scored.push({
      person,
      positive,
      sameFileConflict: membership.sameFileConflicts.has(person.id),
      negativeDominated: negative !== undefined && negative >= positive,
      negativeClear: negative === undefined || positive - negative >= calibration.margin,
    })
  }
  return scored
}
