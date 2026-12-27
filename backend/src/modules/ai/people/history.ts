import { isDeepStrictEqual } from 'node:util'
import { inverse } from '../people-repository.js'
import type { Merge } from './action-book.js'
import { ActionError } from './action-error.js'
import { clearReview, normalizeSuggestion, separate } from './feedback.js'
import type { Book, Face, Person } from './types.js'
import { parseOperation } from './undo-entry.js'

export function operationEntry(before: Book, { after, merge }: { after: Book; merge?: Merge }) {
  return structuredClone({
    before: inverse(before, after),
    after: inverse(after, before),
    ...(merge && { merge: {
      personId: merge.personId,
      sourceId: merge.sourceId,
      targetMembers: Object.values(before.faces).filter((face) => face.personId === merge.personId).map((face) => face.id),
    } }),
  })
}

type Operation = NonNullable<ReturnType<typeof parseOperation>>
type Saved<T> = { before: T; after: T }

function conflict(message: string): never {
  throw new ActionError(`Cannot undo: ${message}`)
}

function revertField<T>(current: T, [before, after]: readonly [T, T]): T {
  return Object.is(current, after) ? before : current
}

function revertIds(current: readonly string[], { before, after }: Saved<readonly string[]>): string[] {
  if (isDeepStrictEqual(current, after)) return [...before]
  const next = new Set(current.filter((id) => before.includes(id) || !after.includes(id)))
  for (const id of before) if (!after.includes(id)) next.add(id)
  return [...next]
}

function canonicalPerson(person: Person): Person {
  return { ...person, identityId: person.identityId ?? null, provisional: person.provisional ?? false, separated: person.separated ?? [] }
}

function restoreLink(current: Person, { before, after }: Saved<Person>) {
  const previous = before.identityId ?? null
  const applied = after.identityId ?? null
  if (previous !== applied && (current.identityId ?? null) !== applied) conflict('a later edit changed this identity link.')
  return revertField(current.identityId, [before.identityId, after.identityId])
}

function restorePersonFields(current: Person, { before, after }: Saved<Person>): Person {
  const identityId = restoreLink(current, { before, after })
  const provisional = revertField(current.provisional, [before.provisional, after.provisional])
  const separated = current.separated !== undefined && !isDeepStrictEqual(current.separated, after.separated)
    ? revertIds(current.separated, { before: before.separated ?? [], after: after.separated ?? [] })
    : before.separated
  return {
    id: current.id,
    name: revertField(current.name, [before.name, after.name]),
    hidden: revertField(current.hidden, [before.hidden, after.hidden]),
    coverId: revertField(current.coverId, [before.coverId, after.coverId]),
    ...(identityId !== undefined && { identityId }),
    ...(provisional !== undefined && { provisional }),
    ...(separated !== undefined && { separated }),
  }
}

function undoPerson(current: Person | undefined, { before, after }: Saved<Person | null>): Person | null {
  if (after === null && current === undefined && before !== null) return { ...before }
  if (after === null || current === undefined) conflict('later album edits depend on this operation.')
  if (before !== null) return restorePersonFields(current, { before, after })
  if (isDeepStrictEqual(canonicalPerson(after), canonicalPerson(current))) return null
  conflict('later album edits depend on this operation.')
}

function restorePeople(people: Map<string, Person>, { before, after, merge }: Operation) {
  if (merge && (!people.has(merge.personId) || people.has(merge.sourceId))) conflict('a later merge changed one of the albums.')
  const applied = new Map(Object.entries(after.people))
  for (const [id, saved] of Object.entries(before.people)) {
    const person = applied.get(id)
    if (person === undefined) conflict('the operation record is invalid.')
    const restored = undoPerson(people.get(id), { before: saved, after: person })
    if (restored === null) people.delete(id)
    else people.set(id, restored)
  }
}

function sameSource(left: Face, right: Face): boolean {
  return left.id === right.id && left.fileId === right.fileId && left.resultId === right.resultId &&
    left.slot === right.slot && left.space === right.space
}

function reviewChanged(current: Face, applied: Face): boolean {
  return current.skipped !== applied.skipped || current.suggestion !== applied.suggestion ||
    current.alternative !== applied.alternative
}

function restoreDecision(current: Face, { before, after }: Saved<Face>) {
  const newerPlacement = current.personId !== after.personId || current.confirmed !== after.confirmed
  const review = newerPlacement || reviewChanged(current, after) ? current : before
  return {
    personId: newerPlacement ? current.personId : before.personId,
    confirmed: newerPlacement ? current.confirmed : before.confirmed,
    core: newerPlacement ? current.core : revertField(current.core, [before.core, after.core]),
    suggestion: review.suggestion,
    alternative: review.alternative,
    skipped: review.skipped,
  }
}

function restoreRejections(current: Face, { before, after }: Saved<Face>) {
  const rejected = revertIds(current.rejected, { before: before.rejected, after: after.rejected })
  if (before.personId !== null && after.personId !== null && before.personId !== after.personId &&
    current.rejected.includes(after.personId) && !after.rejected.includes(after.personId)) {
    rejected.push(before.personId)
  }
  return [...new Set(rejected)]
}

function restoreFace(current: Face, saved: Saved<Face>): Face {
  const { core, alternative, ...decisions } = restoreDecision(current, saved)
  const { core: _core, alternative: _alternative, ...observation } = current
  return { ...observation, ...decisions,
    ...(core !== undefined && { core }), ...(alternative !== undefined && { alternative }),
    rejected: restoreRejections(current, saved).filter((id) => id !== decisions.personId),
  }
}

function clearAutomaticPlacement(face: Face) {
  face.personId = null
  if (face.core !== undefined) face.core = false
  clearReview(face)
}

function repairFace(face: Face, { people, laterAddition }: { people: Map<string, Person>; laterAddition: boolean }) {
  if (face.personId !== null && !people.has(face.personId)) {
    if (face.confirmed) conflict('a later confirmed placement depends on this album.')
    clearAutomaticPlacement(face)
  } else if (laterAddition && !face.confirmed) clearAutomaticPlacement(face)
  face.rejected = face.rejected.filter((id) => people.has(id))
  normalizeSuggestion(face, people)
}

function originalDecision(current: Face, { before, after }: Saved<ReadonlyMap<string, Face>>): Saved<Face> | null {
  const saved = before.get(current.id)
  const applied = after.get(current.id)
  return saved !== undefined && applied !== undefined && sameSource(saved, current) && sameSource(applied, current)
    ? { before: saved, after: applied } : null
}

function restoreFaces(book: Book, { operation, people, active }: {
  operation: Operation; people: Map<string, Person>; active: ReadonlySet<string>
}) {
  const { before, after, merge } = operation
  const decisions = { before: new Map(Object.entries(before.faces)), after: new Map(Object.entries(after.faces)) }
  const originalTargetMembers = new Set(merge?.targetMembers)
  const faces = new Map<string, Face>()
  for (const current of Object.values(book.faces)) {
    const eligible = active.has(current.id)
    const decision = eligible ? originalDecision(current, decisions) : null
    const face = decision ? restoreFace(current, decision) : { ...current }
    const laterAddition = eligible && merge !== undefined && current.personId === merge.personId &&
      decision?.before.personId !== merge.sourceId && !originalTargetMembers.has(current.id)
    repairFace(face, { people, laterAddition })
    faces.set(face.id, face)
  }
  return faces
}

function separateRestoredAlbums(people: Map<string, Person>, { merge, faces }: {
  merge: NonNullable<Operation['merge']>; faces: ReadonlyMap<string, Face>
}) {
  const source = people.get(merge.sourceId)
  const target = people.get(merge.personId)
  if (!source || !target) conflict('the original albums can no longer be restored.')
  if (![...faces.values()].some((face) => face.personId === source.id)) conflict('no original source members can be restored.')
  separate(source, target)
}

function repairPeople(people: Map<string, Person>, { book, active, faces }: {
  book: Book; active: ReadonlySet<string>; faces: ReadonlyMap<string, Face>
}) {
  const original = new Map(Object.entries(book.people))
  for (const person of people.values()) {
    const id = person.coverId
    const restoringCover = id !== original.get(person.id)?.coverId
    if (id !== null && ((restoringCover && !active.has(id)) || faces.get(id)?.personId !== person.id)) person.coverId = null
    if (person.separated !== undefined) person.separated = person.separated.filter((other) => other !== person.id && people.has(other))
  }
}

export function undoOperation(book: Book, { active, entry }: { active: ReadonlySet<string>; entry: unknown }): Book {
  const operation = parseOperation(entry)
  if (!operation) conflict('the operation record is invalid.')
  if (operation.activeFaceIds?.some(id => !active.has(id) || !Object.hasOwn(book.faces, id)))
    conflict('the original faces are no longer available.')
  const people = new Map(Object.entries(book.people).map(([id, person]) => [id, { ...person }]))
  restorePeople(people, operation)
  const faces = restoreFaces(book, { operation, people, active })
  if (operation.merge) separateRestoredAlbums(people, { merge: operation.merge, faces })
  repairPeople(people, { book, active, faces })
  return { people: Object.fromEntries(people), faces: Object.fromEntries(faces) }
}
