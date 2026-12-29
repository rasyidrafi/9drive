import { randomUUID } from 'node:crypto'
import type { Evidence, MatchInput, PersonScore } from './match-evidence.js'
import {
  collectEvidence,
  coVisible,
  getFace,
  getPerson,
  hasConflict,
  isCoreCandidate,
  scorePeople,
} from './match-evidence.js'
import { peoplePolicy, peoplePolicyVersion, withPeoplePolicy } from './policy.js'
import { isAnchor, isIndependent, quality } from './representatives.js'
import type { Book, Face, Person } from './types.js'

const NO_SCORE = -1
const CORE_SOURCES = 3

function validReference(
  book: Book,
  { face, id }: { face: Face; id: string | null | undefined },
): boolean {
  if (face.ignored || id == null || face.rejected.includes(id) || !getPerson(book.people, id)) return false
  return !hasConflict(
    face,
    Object.values(book.faces).filter((ref) => ref.space === face.space && ref.personId === id),
  )
}

function writeFace(book: Book, { before, after }: { before: Face; after: Face }): Book {
  if (
    before.personId === after.personId &&
    before.core === after.core &&
    before.suggestion === after.suggestion &&
    before.alternative === after.alternative
  )
    return book
  return { ...book, faces: { ...book.faces, [after.id]: after } }
}

function cleanReferences(book: Book, face: Face): Book {
  const personId =
    face.confirmed || validReference(book, { face, id: face.personId }) ? face.personId : null
  const suggestible = (id: string | null | undefined): id is string =>
    id != null &&
    !face.skipped &&
    !face.confirmed &&
    validReference(book, { face, id }) &&
    !getPerson(book.people, id)?.hidden &&
    !getPerson(book.people, id)?.provisional
  const suggestion = suggestible(face.suggestion) ? face.suggestion : null
  const alternative =
    suggestion !== null && face.alternative !== suggestion && suggestible(face.alternative)
      ? face.alternative
      : face.alternative === undefined
        ? undefined
        : null
  return writeFace(book, {
    before: face,
    after: {
      ...face,
      suggestion,
      alternative,
      personId,
      core: personId === null && face.core ? false : face.core,
    },
  })
}

function place(
  book: Book,
  {
    face,
    personId,
    suggestion = null,
    alternative,
  }: {
    face: Face
    personId: string | null
    suggestion?: string | null
    alternative?: string
  },
): Book {
  return writeFace(book, {
    before: face,
    after: {
      ...face,
      personId,
      suggestion,
      alternative: alternative ?? (face.alternative === undefined ? undefined : null),
    },
  })
}

function attachCore(
  book: Book,
  { members, person }: { members: readonly Face[]; person: Person },
): Book {
  const faces = { ...book.faces }
  for (const face of members)
    faces[face.id] = {
      ...face,
      personId: person.id,
      core: true,
      suggestion: null,
      alternative: null,
    }
  return { people: { ...book.people, [person.id]: person }, faces }
}

function createPerson(book: Book, members: readonly Face[]): Book {
  let id = randomUUID()
  while (Object.hasOwn(book.people, id) || members.some((face) => face.rejected.includes(id)))
    id = randomUUID()
  return attachCore(book, {
    members,
    person: { id, name: null, hidden: false, coverId: null, provisional: members.length === 2 },
  })
}

function isUnassigned(face: Face): boolean {
  return (
    !face.ignored &&
    face.personId === null &&
    !face.skipped &&
    !face.confirmed &&
    quality(face) >= peoplePolicy().minimumQuality
  )
}

type Decision = {
  evidence: Evidence
  people: (face: Face) => PersonScore[]
}

function outsider(
  decision: Decision,
  { face, cohort }: { face: Face; cohort: readonly Face[] },
): number {
  let best = NO_SCORE
  for (const ref of decision.evidence.pool) {
    if (!isUnassigned(ref) || !isIndependent(face, ref)) continue
    // WHY: Further observations consistent with the entire proposed core are not rival identities.
    if (cohort.length >= CORE_SOURCES && cohort.every(member => !coVisible(member, ref) &&
      decision.evidence.similarity(member, ref) >= peoplePolicy().create)) continue
    if (
      cohort.some(
        (member) =>
          member.id === ref.id || (!isIndependent(member, ref) && !coVisible(member, ref)),
      )
    )
      continue
    best = Math.max(best, decision.evidence.similarity(face, ref))
  }
  return best
}

function reciprocal(
  decision: Decision,
  {
    members,
    threshold,
    personId,
  }: {
    members: readonly Face[]
    threshold: number
    personId?: string
  },
): boolean {
  return members.every((face) => {
    const peers = members.filter((other) => face.id !== other.id)
    if (!peers.every((other) => isIndependent(face, other))) return false
    const weakest = Math.min(...peers.map((other) => decision.evidence.similarity(face, other)))
    const people = decision.people(face)
    const rival = people.find((score) => score.person.id !== personId)?.strongest ?? NO_SCORE
    const negative = people.find((score) => score.person.id === personId)?.negative ?? NO_SCORE
    return (
      weakest >= threshold &&
      weakest - Math.max(rival, negative, outsider(decision, { face, cohort: members })) >=
        peoplePolicy().margin
    )
  })
}

function upgrade(
  book: Book,
  { face, decision, score }: { face: Face; decision: Decision; score: PersonScore },
): Book | undefined {
  const { person } = score
  if (!isCoreCandidate(face) || person.hidden || !person.provisional) return
  const refs = decision.evidence.groups.get(person.id)?.positive ?? []
  if (
    refs.length !== 2 ||
    refs.some((ref) => quality(ref) < peoplePolicy().coreQuality || !isIndependent(ref, face))
  )
    return
  if (
    reciprocal(decision, {
      members: [face, ...refs],
      threshold: peoplePolicy().create,
      personId: person.id,
    })
  ) {
    return attachCore(book, { members: [face], person: { ...person, provisional: false } })
  }
}

function bestPeers(decision: Decision, target: Face): Face[] {
  const { pool, similarity } = decision.evidence
  const ranked = pool
    .filter(
      (face) =>
        isCoreCandidate(face) &&
        decision.evidence.expanded.has(face.id) &&
        isIndependent(face, target) &&
        similarity(target, face) >= peoplePolicy().create,
    )
    .sort(
      (left, right) =>
        similarity(target, right) - similarity(target, left) || left.id.localeCompare(right.id),
    )
  const unique: Face[] = []
  for (const face of ranked) {
    if (unique.every((peer) => isIndependent(peer, face))) unique.push(face)
    if (unique.length === peoplePolicy().representatives) break
  }
  return unique
}

function discover(
  book: Book,
  { face, decision }: { face: Face; decision: Decision },
): Book | undefined {
  if (!isCoreCandidate(face)) return
  const peers = bestPeers(decision, face)
  for (const [index, first] of peers.entries()) {
    for (const second of peers.slice(index + 1)) {
      const members = [face, first, second]
      if (reciprocal(decision, { members, threshold: peoplePolicy().create }))
        return createPerson(book, members)
    }
  }
  const first = peers.at(0)
  if (first && reciprocal(decision, { members: [face, first], threshold: peoplePolicy().pair }))
    return createPerson(book, [face, first])
}

function hasSupport(face: Face, score: PersonScore): boolean {
  const policy = peoplePolicy()
  const threshold = quality(face) >= policy.coreQuality ? policy.place : policy.weakPlace
  return (
    !score.person.hidden &&
    !score.person.provisional &&
    quality(face) >= policy.minimumQuality &&
    score.support >= threshold &&
    score.support - score.negative >= policy.margin
  )
}

function decide(book: Book, { face, decision }: { face: Face; decision: Decision }): Book {
  const scores = decision.people(face)
  const best = scores.at(0)
  if (best) {
    const upgraded = upgrade(book, { face, decision, score: best })
    if (upgraded) return upgraded
    const rival = scores.at(1)?.strongest ?? NO_SCORE
    if (hasSupport(face, best) && best.support - rival >= peoplePolicy().margin)
      return place(book, { face, personId: best.person.id })
  }
  return discover(book, { face, decision }) ?? review(book, { face, scores })
}

function review(book: Book, { face, scores }: { face: Face; scores: PersonScore[] }): Book {
  const policy = peoplePolicy()
  const incumbent = scores.find((score) => score.person.id === face.personId)
  if (
    face.personId !== null &&
    (!incumbent ||
      (incumbent.strongest >= policy.review && incumbent.strongest > incumbent.negative))
  )
    return book
  const plausible = scores.filter(
    (score) =>
      !score.person.hidden &&
      !score.person.provisional &&
      score.strongest >= policy.review &&
      score.strongest - score.negative >= policy.margin,
  )
  const first = plausible.at(0)
  const second = plausible.at(1)
  if (first && second && first.strongest - second.strongest < policy.margin) {
    return place(book, {
      face,
      personId: null,
      suggestion: first.person.id,
      alternative: second.person.id,
    })
  }
  return place(book, { face, personId: null })
}

function scopedMatch(book: Book, input: MatchInput): Book {
  const original = getFace(book.faces, input.target)
  if (!original || original.ignored) return book
  const cleaned = cleanReferences(book, original)
  const face = getFace(cleaned.faces, input.target)
  if (!face || face.skipped || isAnchor(face)) return cleaned
  const evidence = collectEvidence(cleaned, { target: face, input })
  if (!evidence) return cleaned
  const scores = new Map<string, PersonScore[]>()
  return decide(cleaned, {
    face,
    decision: {
      evidence,
      people: (ref) => {
        const cached = scores.get(ref.id)
        if (cached) return cached
        const ranked = scorePeople(cleaned, { face: ref, evidence })
        scores.set(ref.id, ranked)
        return ranked
      },
    },
  })
}

export function match(book: Book, input: MatchInput): Book {
  const target = getFace(book.faces, input.target)
  if (!target || !peoplePolicyVersion(target.space) ||
    Object.values(book.faces).some(face => !face.ignored && face.space !== target.space)) return book
  return withPeoplePolicy(target.space, () => scopedMatch(book, input))
}
