import { randomUUID } from 'node:crypto'
import { collectCandidates, getFace, inspectMembership, isUsableVector, scorePeople, strongestPartner } from './match-evidence.js'
import type { CandidateEntry, ScoredPerson } from './match-evidence.js'
import type { Book, Calibration, Face, Person } from './types.js'

function isValidCalibration(calibration: Calibration | null | undefined): calibration is Calibration {
  return calibration != null && Number.isFinite(calibration.accept)
    && Number.isFinite(calibration.review) && Number.isFinite(calibration.margin)
    && calibration.margin >= 0 && calibration.review <= calibration.accept
}

function withPlacement(book: Book, { target, personId, suggestion }: {
  target: Face; personId: string | null; suggestion: string | null
}): Book {
  if (target.personId === personId && target.suggestion === suggestion && target.confirmed === false) return book
  return {
    ...book,
    faces: { ...book.faces, [target.id]: { ...target, personId, confirmed: false, suggestion } },
  }
}

function hasPerson(people: Partial<Book['people']>, personId: string): boolean {
  return Reflect.get(people, personId) !== undefined
}

function bootstrap(book: Book, { target, partner }: { target: Face; partner: Face }): Book {
  let personId = randomUUID()
  while (hasPerson(book.people, personId)) personId = randomUUID()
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

type Competition = {
  calibration: Calibration
  partner: CandidateEntry | undefined
  ranked: readonly ScoredPerson[]
  scored: readonly ScoredPerson[]
  contenders: readonly ScoredPerson[]
}

function cleanAuto(entry: ScoredPerson, { calibration, partner }: Competition): boolean {
  return entry.positive >= calibration.accept && !entry.sameFileConflict && entry.negativeClear
    && (partner === undefined || entry.positive - partner.similarity >= calibration.margin)
}

function hasWinningPartner({ partner, calibration, ranked }: Competition): boolean {
  const topPositive = ranked.at(0)?.positive
  return partner !== undefined && partner.similarity >= calibration.accept
    && (topPositive === undefined || partner.similarity - topPositive >= calibration.margin)
}

function retainsScoredIncumbent(incumbent: ScoredPerson, competition: Competition): boolean {
  const { contenders, calibration, partner } = competition
  const beaten = contenders.some(entry => entry.person.id !== incumbent.person.id
    && cleanAuto(entry, competition)
    && entry.positive - incumbent.positive >= calibration.margin)
  const partnerBeats = partner !== undefined && hasWinningPartner(competition)
    && partner.similarity - incumbent.positive >= calibration.margin
  return incumbent.positive >= calibration.review && !incumbent.sameFileConflict
    && !incumbent.negativeDominated && incumbent.negativeClear && !beaten && !partnerBeats
}

function retainsIncumbent(competition: Competition, { book, target, rejected, sameFileConflicts }: {
  book: Book; target: Face; rejected: ReadonlySet<string>; sameFileConflicts: ReadonlySet<string>
}): boolean {
  const incumbentId = target.personId
  if (incumbentId === null || target.confirmed || rejected.has(incumbentId)) return false
  const incumbent = competition.scored.find(entry => entry.person.id === incumbentId)
  if (incumbent !== undefined) return retainsScoredIncumbent(incumbent, competition)
  const { contenders, calibration, partner } = competition
  const contested = contenders.some(entry => entry.positive >= calibration.review)
    || (partner !== undefined && partner.similarity >= calibration.accept)
  return hasPerson(book.people, incumbentId) && !sameFileConflicts.has(incumbentId) && !contested
}

function isRejectedPlacement(target: Face, rejected: ReadonlySet<string>): boolean {
  // WHY: An explicit rejection must clear an incumbent or suggestion even when nothing scores.
  return (target.personId !== null && rejected.has(target.personId))
    || (target.suggestion !== null && rejected.has(target.suggestion))
}

function winsAutomaticPlacement(best: ScoredPerson, competition: Competition): boolean {
  if (!cleanAuto(best, competition)) return false
  const secondPositive = competition.ranked.find(entry => entry.person.id !== best.person.id)?.positive ?? -Infinity
  return best.positive - secondPositive >= competition.calibration.margin
}

function decidePlacement(competition: Competition, { book, target, rejected }: {
  book: Book; target: Face; rejected: ReadonlySet<string>
}): Book {
  const { contenders, ranked, calibration, partner } = competition
  const best = contenders.at(0)
  if (best !== undefined && winsAutomaticPlacement(best, competition)) {
    return withPlacement(book, { target, personId: best.person.id, suggestion: null })
  }
  if (!Boolean(target.personId) && partner !== undefined && hasWinningPartner(competition)) {
    return bootstrap(book, { target, partner: partner.face })
  }
  if (best !== undefined && best.positive >= calibration.review) {
    return withPlacement(book, { target, personId: null, suggestion: best.person.id })
  }
  if (ranked.length > 0 || isRejectedPlacement(target, rejected)) {
    return withPlacement(book, { target, personId: null, suggestion: null })
  }
  return book
}

// DESIGN: Match one owner's book within the target's model space, with injected thresholds.
export function match(
  book: Book,
  { target: faceId, vectors, candidates, calibration }: {
    target: string
    vectors: ReadonlyMap<string, number[]>
    candidates: ReadonlySet<string>
    calibration: Calibration
  },
): Book {
  if (!isValidCalibration(calibration)) return book
  const target = getFace(book.faces, faceId)
  if (!target) return book
  const targetVector = vectors.get(faceId)
  if (!targetVector || !isUsableVector(targetVector)) return book
  if (target.skipped || (target.confirmed && target.personId !== null)) return book

  const entries = collectCandidates(book, { target, targetVector, vectors, candidates })
  const membership = inspectMembership(book, { target, candidates })
  const rejected = new Set(target.rejected)
  const scored = scorePeople(book, { entries, target, membership, rejected, calibration })
  const ranked = [...scored].sort((left, right) => right.positive - left.positive || left.person.id.localeCompare(right.person.id))
  const competition = {
    calibration, scored, ranked, partner: strongestPartner(entries, target),
    contenders: ranked.filter(entry => !entry.negativeDominated),
  }
  if (retainsIncumbent(competition, { book, target, rejected, sameFileConflicts: membership.sameFileConflicts })) return book
  return decidePlacement(competition, { book, target, rejected })
}
