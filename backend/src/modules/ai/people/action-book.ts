import { ActionError } from './action-error.js'
import type { Book, Face, Person } from './types.js'

function rejectedOf(face: Face): string[] {
  return Array.isArray(face.rejected) ? face.rejected : []
}

function addRejection(face: Face, personId: string) {
  if (!face.rejected.includes(personId)) face.rejected = [...face.rejected, personId]
}

function clearSuggestion(face: Face, personId: string) {
  if (face.suggestion !== personId) return
  face.suggestion = null
  face.skipped = false
}

export class ActionBook {
  readonly people: Map<string, Person>
  readonly faces: Map<string, Face>
  private readonly clonedPeople = new Set<string>()
  private readonly clonedFaces = new Set<string>()

  constructor(
    book: Book,
    private readonly active: ReadonlySet<string>,
  ) {
    this.people = new Map(Object.entries(book.people))
    this.faces = new Map(Object.entries(book.faces))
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
    if (!this.active.has(id)) throw new ActionError('Face is not active.')
    return face
  }

  eligibleIds(ids: string[]): string[] {
    const unique = [...new Set(ids)]
    for (const id of unique) this.assertEligible(id)
    return unique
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
      face.rejected = face.rejected.filter((rejected) => rejected !== personId)
      face.suggestion = null
      face.skipped = false
      if (previousId !== null && previousId !== personId) {
        addRejection(face, previousId)
        this.repairDetachedCover(previousId, id)
      }
    }
    this.repairCover(personId)
  }

  reject(ids: string[], personId: string) {
    for (const id of ids) {
      const face = this.mutableFace(id)
      const wasMember = face.personId === personId
      if (wasMember) {
        face.personId = null
        face.confirmed = false
      }
      addRejection(face, personId)
      clearSuggestion(face, personId)
      if (wasMember) this.repairDetachedCover(personId, id)
    }
  }

  split(ids: string[]) {
    for (const id of ids) {
      const face = this.mutableFace(id)
      const previousId = face.personId
      if (previousId === null) continue
      face.personId = null
      face.confirmed = false
      addRejection(face, previousId)
      clearSuggestion(face, previousId)
      this.repairDetachedCover(previousId, id)
    }
  }
}

type Merge = { personId: string; sourceId: string }

function conflictsWithMerge(face: Face, { personId, sourceId }: Merge): boolean {
  const rejected = rejectedOf(face)
  if (face.personId === sourceId) return rejected.includes(personId) || rejected.includes(sourceId)
  return face.personId === personId && rejected.includes(sourceId)
}

function migrateMergeReferences(face: Face, { personId, sourceId }: Merge) {
  const nextRejected = [...new Set(face.rejected.map((id) => (id === sourceId ? personId : id)))]
  if (face.personId === sourceId) face.personId = personId
  face.rejected = nextRejected
  if (face.suggestion === sourceId)
    face.suggestion = nextRejected.includes(personId) ? null : personId
  if (face.suggestion !== null && face.suggestion === face.personId) face.suggestion = null
}

/* WHY: Merge migrates even inactive members before removing the source. Preserve the target's metadata and valid
 * cover, each member's confirmation status, and all earlier rejections (including during Trash). */
export function mergePeople(book: ActionBook, merge: Merge) {
  const { personId, sourceId } = merge
  book.assertPerson(sourceId)
  if (personId === sourceId) throw new ActionError('A person cannot be merged into itself.')
  for (const face of book.faces.values()) {
    if (conflictsWithMerge(face, merge))
      throw new ActionError('Merge conflicts with an active rejection.')
  }
  // DESIGN: Snapshot the original faces before changing any references, including inactive ones.
  for (const face of [...book.faces.values()]) {
    if (
      face.personId !== sourceId &&
      !rejectedOf(face).includes(sourceId) &&
      face.suggestion !== sourceId
    )
      continue
    migrateMergeReferences(book.mutableFace(face.id), merge)
  }
  book.people.delete(sourceId)
  book.repairCover(personId)
}
