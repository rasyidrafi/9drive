import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Action, Book, Face, Person } from './types.js'

// Manual Phase 4B/4C decisions as a pure reducer over an in-memory Book.
// The parent owns persistence and one-level undo: it snapshots the Book
// before applying an action and restores that snapshot to undo, so this
// reducer never implements undo itself. `active` holds the face IDs that
// are currently eligible (live source, permissions still valid); only
// those faces may be mutated by an action that names faces. Merge is the
// one exception: it migrates inactive members too so no membership is
// left pointing at the removed source Person.

const personIdSchema = z.uuid()
const faceIdSchema = z.string().regex(/^[0-9a-f]{64}$/)
const faceIdsSchema = z.array(faceIdSchema).min(1).max(100)
const personNameSchema = z.string().trim().min(1).max(191)

export const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create'), ids: faceIdsSchema, name: personNameSchema.optional() }),
  z.strictObject({ type: z.literal('confirm'), ids: faceIdsSchema, personId: personIdSchema }),
  z.strictObject({ type: z.literal('reject'), ids: faceIdsSchema, personId: personIdSchema }),
  z.strictObject({ type: z.literal('move'), ids: faceIdsSchema, personId: personIdSchema }),
  z.strictObject({ type: z.literal('skip'), ids: faceIdsSchema }),
  z.strictObject({ type: z.literal('split'), ids: faceIdsSchema }),
  z.strictObject({ type: z.literal('rename'), personId: personIdSchema, name: personNameSchema }),
  z.strictObject({ type: z.literal('hide'), personId: personIdSchema, hidden: z.boolean() }),
  z.strictObject({ type: z.literal('cover'), personId: personIdSchema, faceId: z.union([faceIdSchema, z.null()]) }),
  z.strictObject({ type: z.literal('merge'), personId: personIdSchema, sourceId: personIdSchema }),
  z.strictObject({ type: z.literal('undo') }),
])

export class ActionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ActionError'
  }
}

function rejectedOf(face: Face): string[] {
  return Array.isArray(face.rejected) ? face.rejected : []
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)]
}

export function applyAction(book: Book, action: Action, active: ReadonlySet<string>): Book {
  const parsed = actionSchema.safeParse(action)
  if (!parsed.success) throw new ActionError('Invalid action.')
  if (!book || typeof book !== 'object' || !book.people || typeof book.people !== 'object'
    || !book.faces || typeof book.faces !== 'object') {
    throw new ActionError('Invalid people book.')
  }
  if (!active || typeof active.has !== 'function') throw new ActionError('Invalid active face set.')

  const people: Book['people'] = { ...book.people }
  const faces: Book['faces'] = { ...book.faces }
  const clonedPeople = new Set<string>()
  const clonedFaces = new Set<string>()

  const mutablePerson = (id: string): Person => {
    if (!clonedPeople.has(id)) {
      people[id] = { ...people[id] }
      clonedPeople.add(id)
    }
    return people[id]
  }

  const mutableFace = (id: string): Face => {
    if (!clonedFaces.has(id)) {
      const original = faces[id]
      faces[id] = { ...original, rejected: [...rejectedOf(original)] }
      clonedFaces.add(id)
    }
    return faces[id]
  }

  const assertPerson = (id: string): Person => {
    const person = people[id]
    if (!person) throw new ActionError('Person not found.')
    return person
  }

  const assertEligibleFaces = (ids: string[]): string[] => {
    const unique = dedupe(ids)
    for (const id of unique) {
      if (!faces[id]) throw new ActionError('Face not found.')
      if (!active.has(id)) throw new ActionError('Face is not active.')
    }
    return unique
  }

  // A null override means the view chooses the best currently visible member.
  const repairCover = (personId: string) => {
    const person = people[personId]
    if (!person) return
    const cover = person.coverId
    if (cover === null || faces[cover]?.personId === personId) return
    mutablePerson(personId).coverId = null
  }

  const repairCoverIfDetached = (personId: string, faceId: string) => {
    if (people[personId]?.coverId === faceId) repairCover(personId)
  }

  const addRejection = (face: Face, personId: string) => {
    if (!face.rejected.includes(personId)) face.rejected = [...face.rejected, personId]
  }

  // Attach faces to a Person as confirmed manual members. Any previous
  // Person is rejected for those faces, so the automatic engine cannot
  // put the same face back there. Used by move and create; confirm goes
  // through the same path after rejecting faces of another Person.
  const assignFaces = (ids: string[], personId: string) => {
    for (const id of ids) {
      const face = mutableFace(id)
      const previousId = face.personId
      face.personId = personId
      face.confirmed = true
      face.rejected = face.rejected.filter(rejected => rejected !== personId)
      face.suggestion = null
      face.skipped = false
      if (previousId !== null && previousId !== personId) {
        addRejection(face, previousId)
        repairCoverIfDetached(previousId, id)
      }
    }
    repairCover(personId)
  }

  const rejectFaces = (ids: string[], personId: string) => {
    for (const id of ids) {
      const face = mutableFace(id)
      const wasMember = face.personId === personId
      if (wasMember) {
        face.personId = null
        face.confirmed = false
      }
      addRejection(face, personId)
      if (face.suggestion === personId) {
        face.suggestion = null
        face.skipped = false
      }
      if (wasMember) repairCoverIfDetached(personId, id)
    }
  }

  const splitFaces = (ids: string[]) => {
    for (const id of ids) {
      const face = mutableFace(id)
      const previousId = face.personId
      if (previousId === null) continue
      face.personId = null
      face.confirmed = false
      addRejection(face, previousId)
      if (face.suggestion === previousId) {
        face.suggestion = null
        face.skipped = false
      }
      repairCoverIfDetached(previousId, id)
    }
  }

  // Merge keeps the target Person (name, visibility and a still-valid
  // cover included) and removes the source. Membership migrates with
  // each face's confirmed flag preserved, so automatic members are not
  // silently confirmed. Rejection references to the source are rewritten
  // to the target. Never discard an earlier rejection, even during Trash.
  const mergePeople = (targetId: string, sourceId: string) => {
    assertPerson(targetId)
    assertPerson(sourceId)
    if (targetId === sourceId) throw new ActionError('A person cannot be merged into itself.')
    for (const face of Object.values(faces)) {
      const rejected = rejectedOf(face)
      if (face.personId === sourceId && (rejected.includes(targetId) || rejected.includes(sourceId))) {
        throw new ActionError('Merge conflicts with an active rejection.')
      }
      if (face.personId === targetId && rejected.includes(sourceId)) {
        throw new ActionError('Merge conflicts with an active rejection.')
      }
    }
    for (const original of Object.values(faces)) {
      const rejected = rejectedOf(original)
      if (original.personId !== sourceId && !rejected.includes(sourceId) && original.suggestion !== sourceId) continue
      const face = mutableFace(original.id)
      const nextRejected = dedupe(rejected.map(personId => personId === sourceId ? targetId : personId))
      if (original.personId === sourceId) face.personId = targetId
      face.rejected = nextRejected
      if (face.suggestion === sourceId) face.suggestion = nextRejected.includes(targetId) ? null : targetId
      if (face.suggestion !== null && face.suggestion === face.personId) face.suggestion = null
    }
    delete people[sourceId]
    repairCover(targetId)
  }

  const act = parsed.data
  switch (act.type) {
    case 'create': {
      const ids = assertEligibleFaces(act.ids)
      let id = randomUUID()
      while (people[id]) id = randomUUID()
      people[id] = { id, name: act.name ?? null, hidden: false, coverId: null }
      clonedPeople.add(id)
      assignFaces(ids, id)
      break
    }
    case 'confirm': {
      assertPerson(act.personId)
      const ids = assertEligibleFaces(act.ids)
      for (const id of ids) {
        const currentId = faces[id].personId
        if (currentId !== null && currentId !== act.personId) {
          throw new ActionError('Face already belongs to another person.')
        }
      }
      assignFaces(ids, act.personId)
      break
    }
    case 'reject': {
      assertPerson(act.personId)
      rejectFaces(assertEligibleFaces(act.ids), act.personId)
      break
    }
    case 'move': {
      assertPerson(act.personId)
      assignFaces(assertEligibleFaces(act.ids), act.personId)
      break
    }
    case 'skip': {
      for (const id of assertEligibleFaces(act.ids)) mutableFace(id).skipped = true
      break
    }
    case 'split': {
      splitFaces(assertEligibleFaces(act.ids))
      break
    }
    case 'rename': {
      assertPerson(act.personId)
      mutablePerson(act.personId).name = act.name
      break
    }
    case 'hide': {
      assertPerson(act.personId)
      mutablePerson(act.personId).hidden = act.hidden
      break
    }
    case 'cover': {
      assertPerson(act.personId)
      if (act.faceId === null) {
        mutablePerson(act.personId).coverId = null
      } else {
        if (!faces[act.faceId]) throw new ActionError('Face not found.')
        if (!active.has(act.faceId)) throw new ActionError('Face is not active.')
        if (faces[act.faceId].personId !== act.personId) {
          throw new ActionError('Cover face is not a member of the person.')
        }
        mutablePerson(act.personId).coverId = act.faceId
      }
      break
    }
    case 'merge': {
      mergePeople(act.personId, act.sourceId)
      break
    }
    case 'undo': {
      throw new ActionError('Undo is handled by the caller snapshot.')
    }
    default: {
      throw new ActionError('Invalid action.')
    }
  }
  return { people, faces }
}
