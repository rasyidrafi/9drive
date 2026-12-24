import { randomUUID } from 'node:crypto'
import type { Book, Calibration, Face, Person } from './types.js'

// Single-owner, single-space decision; thresholds are always injected. An
// automatic group without human anchors uses complete linkage (weakest
// direct similarity), never a transitive chain through its closest member.
// Once confirmed anchors exist, only they can contribute positive evidence.
// A nearby negative can suppress a win, but never identifies another person.
type CandidateEntry = { face: Face; similarity: number }
type ScoredPerson = {
  person: Person
  positive: number
  negative: number | undefined
  sameFileConflict: boolean
  negativeDominated: boolean
  negativeClear: boolean
}

function cosine(a: readonly number[], b: readonly number[]): number | null {
  if (a.length !== b.length || a.length === 0) return null
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    dot += x * y
    normA += x * x
    normB += y * y
  }
  if (!Number.isFinite(dot) || !Number.isFinite(normA) || !Number.isFinite(normB) || normA <= 0 || normB <= 0) return null
  const value = dot / (Math.sqrt(normA) * Math.sqrt(normB))
  if (!Number.isFinite(value)) return null
  return Math.min(1, Math.max(-1, value))
}

function isValidCalibration(calibration: Calibration): boolean {
  return !!calibration
    && Number.isFinite(calibration.accept)
    && Number.isFinite(calibration.review)
    && Number.isFinite(calibration.margin)
    && calibration.margin >= 0
    && calibration.review <= calibration.accept
}

function withPlacement(book: Book, target: Face, personId: string | null, suggestion: string | null): Book {
  if (target.personId === personId && target.suggestion === suggestion && target.confirmed === false) return book
  return {
    ...book,
    faces: { ...book.faces, [target.id]: { ...target, personId, confirmed: false, suggestion } },
  }
}

function bootstrap(book: Book, target: Face, partner: Face): Book {
  let personId = randomUUID()
  while (book.people[personId] !== undefined) personId = randomUUID()
  const person: Person = { id: personId, name: null, hidden: false, coverId: null }
  return {
    people: { ...book.people, [personId]: person },
    faces: {
      ...book.faces,
      [target.id]: { ...target, personId, confirmed: false, suggestion: null },
      [partner.id]: { ...partner, personId, confirmed: false, suggestion: null },
    },
  }
}

export function match(
  book: Book,
  faceId: string,
  vectors: ReadonlyMap<string, number[]>,
  candidates: ReadonlySet<string>,
  calibration: Calibration,
): Book {
  if (!isValidCalibration(calibration)) return book
  const target = book.faces[faceId]
  if (!target || target.id !== faceId) return book
  const targetVector = vectors.get(faceId)
  if (!targetVector || cosine(targetVector, targetVector) === null) return book
  if (target.skipped) return book
  if (target.confirmed && target.personId !== null) return book

  const entries: CandidateEntry[] = []
  for (const id of candidates) {
    if (id === faceId) continue
    const face = book.faces[id]
    if (!face || face.id !== id || face.space !== target.space) continue
    const vector = vectors.get(id)
    if (!vector) continue
    const similarity = cosine(targetVector, vector)
    if (similarity === null) continue
    entries.push({ face, similarity })
  }

  const trustedPositive = new Map<string, number>()
  const automaticPositive = new Map<string, number>()
  const strongestNegative = new Map<string, number>()
  const raise = (map: Map<string, number>, key: string, value: number) => {
    const current = map.get(key)
    if (current === undefined || value > current) map.set(key, value)
  }
  for (const { face, similarity } of entries) {
    // A skip is no identity decision: skipped faces are evidence for nobody.
    if (face.skipped) continue
    if (face.personId !== null && face.fileId !== target.fileId) {
      if (face.confirmed) raise(trustedPositive, face.personId, similarity)
      else automaticPositive.set(face.personId, Math.min(automaticPositive.get(face.personId) ?? 1, similarity))
    }
    for (const rejectedPersonId of face.rejected) raise(strongestNegative, rejectedPersonId, similarity)
  }

  let partner: CandidateEntry | undefined
  for (const entry of entries) {
    const { face, similarity } = entry
    if (face.personId !== null || face.confirmed || face.skipped || face.suggestion || face.fileId === target.fileId) continue
    if (!partner || similarity > partner.similarity
      || (similarity === partner.similarity && face.id < partner.face.id)) partner = entry
  }

  const incomplete = new Set<string>()
  const sameFileConflicts = new Set<string>()
  for (const face of Object.values(book.faces)) {
    if (face.space !== target.space || face.id === target.id) continue
    if (face.personId && !candidates.has(face.id) && !face.skipped) incomplete.add(face.personId)
    if (face.fileId === target.fileId && face.personId !== null) {
      sameFileConflicts.add(face.personId)
    }
  }

  const rejected = new Set(target.rejected)
  const scored: ScoredPerson[] = []
  for (const person of Object.values(book.people)) {
    if (rejected.has(person.id)) continue
    const positive = trustedPositive.get(person.id) ?? (incomplete.has(person.id) ? undefined : automaticPositive.get(person.id))
    if (positive === undefined) continue
    const negative = strongestNegative.get(person.id)
    scored.push({
      person,
      positive,
      negative,
      sameFileConflict: sameFileConflicts.has(person.id),
      negativeDominated: negative !== undefined && negative >= positive,
      negativeClear: negative === undefined || positive - negative >= calibration.margin,
    })
  }
  const ranked = [...scored].sort((a, b) => b.positive - a.positive || a.person.id.localeCompare(b.person.id))
  const contenders = ranked.filter(entry => !entry.negativeDominated)
  const best: ScoredPerson | undefined = contenders[0]
  const topPositive: number | undefined = ranked[0]?.positive

  const cleanAuto = (entry: ScoredPerson) => entry.positive >= calibration.accept
    && !entry.sameFileConflict
    && entry.negativeClear
    && (partner === undefined || entry.positive - partner.similarity >= calibration.margin)

  const incumbentId = target.personId
  if (incumbentId !== null && !target.confirmed && !rejected.has(incumbentId)) {
    const incumbent = scored.find(entry => entry.person.id === incumbentId)
    if (incumbent === undefined) {
      const contested = contenders.some(entry => entry.positive >= calibration.review)
        || (partner !== undefined && partner.similarity >= calibration.accept)
      if (book.people[incumbentId] !== undefined && !sameFileConflicts.has(incumbentId) && !contested) return book
    } else {
      const beaten = contenders.some(entry => entry.person.id !== incumbentId
        && cleanAuto(entry)
        && entry.positive - incumbent.positive >= calibration.margin)
      const partnerBeats = partner !== undefined
        && partner.similarity >= calibration.accept
        && partner.similarity - incumbent.positive >= calibration.margin
        && (topPositive === undefined || partner.similarity - topPositive >= calibration.margin)
      if (incumbent.positive >= calibration.review
        && !incumbent.sameFileConflict
        && !incumbent.negativeDominated
        && incumbent.negativeClear
        && !beaten
        && !partnerBeats) return book
    }
  }

  const secondPositive = best === undefined
    ? -Infinity
    : (ranked.find(entry => entry.person.id !== best.person.id)?.positive ?? -Infinity)

  if (best !== undefined
    && cleanAuto(best)
    && best.positive - secondPositive >= calibration.margin) {
    return withPlacement(book, target, best.person.id, null)
  }

  if (!target.personId && partner !== undefined
    && partner.similarity >= calibration.accept
    && (topPositive === undefined || partner.similarity - topPositive >= calibration.margin)) {
    return bootstrap(book, target, partner.face)
  }

  if (best !== undefined && best.positive >= calibration.review) {
    return withPlacement(book, target, null, best.person.id)
  }

  if (scored.length > 0) return withPlacement(book, target, null, null)
  // An explicit rejection of the incumbent/suggested Person is not absent
  // evidence: it must clear that placement even when nothing scores.
  if ((target.personId !== null && rejected.has(target.personId))
    || (target.suggestion !== null && rejected.has(target.suggestion))) {
    return withPlacement(book, target, null, null)
  }
  return book
}
