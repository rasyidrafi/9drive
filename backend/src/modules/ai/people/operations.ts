import { Prisma } from '@prisma/client'
import type { Inventory, Tx } from '../people-repository.js'
import { ActionError } from './action-error.js'
import { operationEntry, undoOperation } from './history.js'
import type { Book } from './types.js'

const HISTORY_LIMIT = 20
type Change = {
  userId: string; revision: number; kind: string; before: Book; after: Book
  merge?: { sourceId: string; personId: string }
}

export async function recordOperation(tx: Tx, change: Change) {
  const { userId, revision, kind, before, after, merge } = change
  const entry = operationEntry(before, { after, merge })
  await tx.aiPeopleOperation.create({ data: { userId, revision, kind, entry } })
  const expired = await tx.aiPeopleOperation.findFirst({ where: { userId }, orderBy: { revision: 'desc' },
    skip: HISTORY_LIMIT, select: { revision: true } })
  if (expired) await tx.aiPeopleOperation.deleteMany({ where: { userId, revision: { lte: expired.revision } } })
}

export function latest(tx: Tx, userId: string) {
  return tx.aiPeopleOperation.findFirst({ where: { userId }, orderBy: { revision: 'desc' } })
}

export async function historyStatus(tx: Tx, { userId, data }: { userId: string; data: Inventory }) {
  const history = await tx.aiPeopleOperation.findMany({ where: { userId }, orderBy: { revision: 'desc' },
    take: HISTORY_LIMIT, select: { kind: true, createdAt: true } })
  const operation = history.length ? await latest(tx, userId) : null
  let undoConflict = null
  if (operation) {
    try { undoOperation(data.book, { active: data.active, entry: operation.entry }) }
    catch (error) {
      if (!(error instanceof ActionError)) throw error
      undoConflict = error.message
    }
  }
  return { history, canUndo: !!operation && undoConflict === null, undoConflict }
}

// WHY: History is not a second archive. Discard inverses whose original source generations no longer exist.
export async function pruneHistory(tx: Tx, userId: string) {
  const invalid = await tx.$queryRaw<{ id: string }[]>`SELECT DISTINCT o.id FROM ai_people_operations o
    JOIN JSON_TABLE(o.entry, '$.before.faces.*' COLUMNS(face_id CHAR(64) PATH '$.id')) AS r
    LEFT JOIN ai_people_faces a ON a.user_id=o.user_id AND a.id=r.face_id COLLATE utf8mb4_unicode_ci
    WHERE o.user_id=${userId} AND a.id IS NULL`
  if (invalid.length) await tx.$executeRaw`DELETE FROM ai_people_operations
    WHERE user_id=${userId} AND id IN (${Prisma.join(invalid.map(row => row.id))})`
}
