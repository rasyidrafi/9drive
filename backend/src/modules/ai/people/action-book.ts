import { ActionError } from './action-error.js'
import { clearReview, isSeparated, normalizeSuggestion } from './feedback.js'
import { applyFaceDisposition, type FaceDispositionAction } from './face-disposition-pure.js'
import type { Book, Face, Person } from './types.js'

function rejectedOf(face: Face): string[] {
  return Array.isArray(face.rejected) ? face.rejected : []
}

function addRejection(face: Face, personId: string) {
  if (!face.rejected.includes(personId)) face.rejected = [...face.rejected, personId]
}

export class ActionBook {
  readonly people: Map<string, Person>
  readonly faces: Map<string, Face>
  private readonly clonedPeople = new Set<string>()
  private readonly clonedFaces = new Set<string>()

  constructor(
    book: Book,
    private readonly active: ReadonlySet<string>,
    private readonly ignored: ReadonlySet<string> = new Set(),
  ) {
    this.people = new Map(Object.entries(book.people))
    this.faces = new Map(Object.entries(book.faces))
  }

  result(): Book {
    return { people: Object.fromEntries(this.people), faces: Object.fromEntries(this.faces) }
  }

  assertPerson(id: string): Person {
    const person = this.people.get(id)
    if (person === undefined) throw new ActionError('Person not found.')
    return person
  }

  // WHY: Explicit face edits must only touch eligible faces (live source and current permissions).
  assertEligible(id: string): Face {
    const face = this.faces.get(id)
    if (face === undefined) throw new ActionError('Face not found.')
    if (!this.active.has(id) || this.ignored.has(id) || face.ignored === true) throw new ActionError('Face is not active.')
    return face
  }

  eligibleIds(ids: string[]): string[] {
    const unique = [...new Set(ids)]
    for (const id of unique) this.assertEligible(id)
    return unique
  }

  ignoredIds(ids: string[]): string[] {
    const unique = [...new Set(ids)]
    for (const id of unique) {
      const face = this.getFace(id)
      if (!this.ignored.has(id) || face.ignored !== true) throw new ActionError('Face is not ignored.')
    }
    return unique
  }

  disposition(ids: string[], action: FaceDispositionAction) {
    const targets = action === 'restore' ? this.ignoredIds(ids) : this.eligibleIds(ids)
    for (const id of targets) {
      const face = this.mutableFace(id)
      if (action === 'unassign' && face.personId === null) throw new ActionError('Face is not assigned.')
      if (action === 'resume' && !face.skipped) throw new ActionError('Face is not dismissed.')
      const previousPersonId = applyFaceDisposition(face, action)
      if (previousPersonId !== null) this.repairDetachedCover(previousPersonId, id)
    }
  }

  dismiss(ids: string[]) {
    for (const id of ids) clearReview(this.mutableFace(id))
  }

  assertConfirmable(ids: string[], personId: string) {
    for (const id of ids) {
      const face = this.getFace(id)
      if (face.personId !== null && face.personId !== personId) {
        throw new ActionError('Face already belongs to another person.')
      }
    }
  }

  private getFace(id: string): Face {
    const face = this.faces.get(id)
    if (face === undefined) throw new ActionError('Face not found.')
    return face
  }

  mutablePerson(id: string): Person {
    const person = this.assertPerson(id)
    if (this.clonedPeople.has(id)) return person
    const copy = { ...person }
    this.people.set(id, copy)
    this.clonedPeople.add(id)
    return copy
  }

  mutableFace(id: string): Face {
    const face = this.getFace(id)
    if (this.clonedFaces.has(id)) return face
    const copy = { ...face, rejected: [...rejectedOf(face)] }
    this.faces.set(id, copy)
    this.clonedFaces.add(id)
    return copy
  }

  // DESIGN: A null cover override lets the view choose the best currently visible member.
  repairCover(personId: string) {
    const cover = this.people.get(personId)?.coverId
    if (cover == null || this.faces.get(cover)?.personId === personId) return
    this.mutablePerson(personId).coverId = null
  }

  private repairDetachedCover(personId: string, faceId: string) {
    if (this.people.get(personId)?.coverId === faceId) this.repairCover(personId)
  }

  // WHY: Reject the previous person so automatic matching cannot undo a manual assignment.
  assign(ids: string[], personId: string) {
    for (const id of ids) {
      const face = this.mutableFace(id)
      const previousId = face.personId
      face.personId = personId
      face.confirmed = true
      if (face.core !== undefined && previousId !== personId) face.core = false
      face.rejected = face.rejected.filter((rejected) => rejected !== personId)
      clearReview(face)
      if (previousId !== null && previousId !== personId) {
        addRejection(face, previousId)
        this.repairDetachedCover(previousId, id)
      }
    }
    if (this.assertPerson(personId).provisional) this.mutablePerson(personId).provisional = false
    this.repairCover(personId)
  }

  reject(ids: string[], personId: string) {
    for (const id of ids) {
      const face = this.mutableFace(id)
      const wasMember = face.personId === personId
      if (wasMember) {
        face.personId = null
        face.confirmed = false
        if (face.core !== undefined) face.core = false
      }
      addRejection(face, personId)
      normalizeSuggestion(face, this.people)
      if (wasMember) this.repairDetachedCover(personId, id)
    }
  }

}

export type Merge = { personId: string; sourceId: string }

export function conflictsWithMerge(face: Face, { personId, sourceId }: Merge): boolean {
  const rejected = rejectedOf(face)
  return (face.personId === sourceId || face.personId === personId) &&
    (rejected.includes(personId) || rejected.includes(sourceId))
}

function migrateMergeReferences(face: Face, { personId, sourceId }: Merge) {
  const nextRejected = [...new Set(face.rejected.map((id) => (id === sourceId ? personId : id)))]
  if (face.personId === sourceId) face.personId = personId
  face.rejected = nextRejected
  if (face.suggestion === sourceId) face.suggestion = personId
  if (face.alternative === sourceId) face.alternative = personId
}

function migrateSeparation(book: ActionBook, merge: Merge) {
  const { personId, sourceId } = merge
  const target = book.mutablePerson(personId)
  const source = book.assertPerson(sourceId)
  const separated = [...new Set([...(target.separated ?? []), ...(source.separated ?? [])])]
    .filter((id) => id !== personId && id !== sourceId)
    .sort()
  if (target.separated !== undefined || separated.length) target.separated = separated
  for (const person of book.people.values()) {
    if (person.id === sourceId || !person.separated?.includes(sourceId)) continue
    book.mutablePerson(person.id).separated = [...new Set(person.separated.map((id) => id === sourceId ? personId : id))].sort()
  }
}

function referencesMerge(face: Face, { personId, sourceId }: Merge): boolean {
  return face.personId === sourceId || rejectedOf(face).includes(sourceId) ||
    face.suggestion === sourceId || face.suggestion === personId ||
    face.alternative === sourceId || face.alternative === personId
}

function belongsToMerge(id: string | null | undefined, { personId, sourceId }: Merge) {
  return id === personId || id === sourceId
}

function repairIgnoredMerge(book: ActionBook, { face, merge }: { face: Face; merge: Merge }) {
  const { personId, sourceId } = merge
  const touchesMergedPerson = belongsToMerge(face.personId, merge)
  const referencesMergedPerson = rejectedOf(face).includes(sourceId) || belongsToMerge(face.suggestion, merge) ||
    belongsToMerge(face.alternative, merge)
  if (!touchesMergedPerson && !referencesMergedPerson) return
  const mutable = book.mutableFace(face.id)
  if (touchesMergedPerson) {
    mutable.personId = null
    mutable.confirmed = false
    if (mutable.core !== undefined) mutable.core = false
  }
  mutable.rejected = [...new Set(mutable.rejected.map(id => id === sourceId ? personId : id))]
  if (belongsToMerge(mutable.suggestion, merge)) mutable.suggestion = null
  if (belongsToMerge(mutable.alternative, merge)) mutable.alternative = null
}

function assertMergeAllowed(book: ActionBook, merge: Merge) {
  const { personId, sourceId } = merge
  const source = book.assertPerson(sourceId)
  const target = book.assertPerson(personId)
  if (personId === sourceId) throw new ActionError('A person cannot be merged into itself.')
  if (source.identityId != null && target.identityId != null && source.identityId !== target.identityId)
    throw new ActionError('Unlink one of the identities before merging these clusters.')
  if (isSeparated(source, target)) throw new ActionError('Merge conflicts with a separation.')
  for (const face of book.faces.values()) {
    if (face.ignored) continue
    if (conflictsWithMerge(face, merge))
      throw new ActionError('Merge conflicts with an active rejection.')
  }
  return source
}

export function mergePeople(book: ActionBook, merge: Merge) {
  const { personId, sourceId } = merge
  const source = assertMergeAllowed(book, merge)
  migrateSeparation(book, merge)
  book.people.delete(sourceId)
  for (const face of book.faces.values()) {
    if (face.ignored) {
      repairIgnoredMerge(book, { face, merge })
      continue
    }
    if (!referencesMerge(face, merge)) continue
    const mutable = book.mutableFace(face.id)
    migrateMergeReferences(mutable, merge)
    normalizeSuggestion(mutable, book.people)
  }
  const canonical = book.mutablePerson(personId)
  if (canonical.identityId == null && source.identityId != null) {
    canonical.identityId = source.identityId
    canonical.hidden = source.hidden
  }
  canonical.name ??= source.name
  canonical.coverId ??= source.coverId
  book.repairCover(personId)
}
