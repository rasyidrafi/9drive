import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Action, Book } from './types.js'
import { ActionBook, mergePeople } from './action-book.js'
import { ActionError } from './action-error.js'
import { separate } from './feedback.js'

export { ActionError } from './action-error.js'

const MAX_ACTION_FACES = 100
const MAX_PERSON_NAME_LENGTH = 191
const personIdSchema = z.uuid()
const faceIdSchema = z.string().regex(/^[0-9a-f]{64}$/)
const faceIdsSchema = z.array(faceIdSchema).min(1).max(MAX_ACTION_FACES)
const dispositionIdsSchema = faceIdsSchema.refine(ids => new Set(ids).size === ids.length)
const personNameSchema = z.string().trim().min(1).max(MAX_PERSON_NAME_LENGTH)

export const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('create'), ids: faceIdsSchema, name: personNameSchema.optional() }),
  z.strictObject({ type: z.literal('confirm'), ids: faceIdsSchema, personId: personIdSchema }),
  z.strictObject({ type: z.literal('reject'), ids: faceIdsSchema, personId: personIdSchema }),
  z.strictObject({ type: z.literal('move'), ids: faceIdsSchema, personId: personIdSchema }),
  z.strictObject({ type: z.literal('skip'), ids: faceIdsSchema }),
  z.strictObject({ type: z.literal('split'), ids: faceIdsSchema }),
  z.strictObject({ type: z.enum(['ignore', 'restore', 'unassign', 'resume']), ids: dispositionIdsSchema }),
  z.strictObject({ type: z.literal('rename'), personId: personIdSchema, name: personNameSchema }),
  z.strictObject({ type: z.literal('hide'), personId: personIdSchema, hidden: z.boolean() }),
  z.strictObject({ type: z.literal('cover'), personId: personIdSchema, faceId: z.union([faceIdSchema, z.null()]) }),
  z.strictObject({ type: z.literal('merge'), personId: personIdSchema, sourceId: personIdSchema }),
  z.strictObject({ type: z.literal('separate'), personId: personIdSchema, sourceId: personIdSchema }),
  z.strictObject({ type: z.literal('undo') }),
])

type ParsedAction = z.infer<typeof actionSchema>
type FaceAction = Extract<ParsedAction, { ids: string[] }>
type DispositionAction = Extract<FaceAction, { type: 'ignore' | 'restore' | 'unassign' | 'resume' }>
type ExistingFaceAction = Exclude<FaceAction, { type: 'create' } | DispositionAction>

function createPerson(book: ActionBook, attributes: { ids: string[]; name?: string }) {
  const ids = book.eligibleIds(attributes.ids)
  let id = randomUUID()
  while (book.people.has(id)) id = randomUUID()
  book.people.set(id, { id, name: attributes.name ?? null, hidden: false, coverId: null })
  book.assign(ids, id)
}

function splitPerson(book: ActionBook, ids: string[]) {
  const groups = new Map<string, string[]>()
  for (const id of ids) {
    const source = book.assertEligible(id).personId
    if (source === null) continue
    const group = groups.get(source)
    if (group) group.push(id)
    else groups.set(source, [id])
  }
  for (const group of groups.values()) createPerson(book, { ids: group })
}

function isDispositionAction(act: FaceAction): act is DispositionAction {
  return act.type === 'ignore' || act.type === 'restore' || act.type === 'unassign' || act.type === 'resume'
}

function applyExistingFaceAction(book: ActionBook, act: ExistingFaceAction): void {
  if ('personId' in act) book.assertPerson(act.personId)
  const ids = book.eligibleIds(act.ids)
  switch (act.type) {
    case 'confirm':
      book.assertConfirmable(ids, act.personId)
      return book.assign(ids, act.personId)
    case 'move': return book.assign(ids, act.personId)
    case 'reject': return book.reject(ids, act.personId)
    case 'skip': return book.dismiss(ids)
    case 'split': return splitPerson(book, ids)
  }
}

function applyFaceAction(book: ActionBook, act: FaceAction): void {
  if (act.type === 'create') return createPerson(book, act)
  if (isDispositionAction(act)) return book.disposition(act.ids, act.type)
  return applyExistingFaceAction(book, act)
}

function setCover(book: ActionBook, act: Extract<ParsedAction, { type: 'cover' }>) {
  if (act.faceId !== null) {
    const face = book.assertEligible(act.faceId)
    if (face.personId !== act.personId) throw new ActionError('Cover face is not a member of the person.')
  }
  book.mutablePerson(act.personId).coverId = act.faceId
}

function applyPersonAction(book: ActionBook, act: Exclude<ParsedAction, FaceAction | { type: 'undo' }>): void {
  book.assertPerson(act.personId)
  switch (act.type) {
    case 'rename': book.mutablePerson(act.personId).name = act.name; return
    case 'hide': book.mutablePerson(act.personId).hidden = act.hidden; return
    case 'cover': return setCover(book, act)
    case 'merge': return mergePeople(book, act)
    case 'separate':
      if (act.personId === act.sourceId) throw new ActionError('Choose two different albums.')
      return separate(book.mutablePerson(act.personId), book.mutablePerson(act.sourceId))
  }
}

function isObject(value: unknown): boolean {
  return value !== null && typeof value === 'object'
}

function assertReducerInput(book: Book, active: ReadonlySet<string> | null | undefined) {
  if (!isObject(book) || !isObject(book.people) || !isObject(book.faces)) throw new ActionError('Invalid people book.')
  if (typeof active?.has !== 'function') throw new ActionError('Invalid active face set.')
}

// DESIGN: The caller persists the pure reducer's result and handles operation history.
export function applyAction(book: Book, { action, active, ignored = new Set() }: {
  action: Action; active: ReadonlySet<string>; ignored?: ReadonlySet<string>
}): Book {
  const parsed = actionSchema.safeParse(action)
  if (!parsed.success) throw new ActionError('Invalid action.')
  assertReducerInput(book, active)
  const next = new ActionBook(book, active, ignored)
  const act = parsed.data
  if (act.type === 'undo') throw new ActionError('Undo is handled by the caller snapshot.')
  if ('ids' in act) applyFaceAction(next, act)
  else applyPersonAction(next, act)
  return next.result()
}
