import { Prisma } from '@prisma/client'
import type { Tx } from '../people-repository.js'
import { ActionError } from './action-error.js'
import { operationEntry } from './history.js'
import type { IdentityChange } from './identity.js'
import type { Book } from './types.js'

const HISTORY_LIMIT = 20
type Change = {
  userId: string; profileId: string; revision: number; kind: string; before: Book; after: Book
  merge?: { sourceId: string; personId: string }
  identities?: IdentityChange[]
  profileIds?: string[]
  active?: ReadonlySet<string>
}

export async function recordOperation(tx: Tx, change: Change) {
  const { userId, profileId, revision, kind, before, after, merge, active, identities = [] } = change
  const delta = operationEntry(before, { after, merge })
  const touchedFaces = Object.keys(delta.before.faces)
  const touchedClusters = [...Object.values(delta.before.people), ...Object.values(delta.after.people)]
  if (!touchedFaces.length && !touchedClusters.length && !identities.length) return
  const linked = [...new Set(touchedClusters.flatMap(cluster => cluster?.identityId == null ? [] : [cluster.identityId]))]
  const shared = linked.length ? await tx.aiCluster.findMany({ where: { userId, identityId: { in: linked } },
    distinct: ['profileId'], select: { profileId: true } }) : []
  const entry = { ...delta, profileId,
    profileIds: [...new Set([profileId, ...(change.profileIds ?? []), ...shared.map(scope => scope.profileId)])].sort(),
    identities, activeFaceIds: touchedFaces.filter(id => active?.has(id) ?? true) }
  await tx.aiPeopleOperation.create({ data: { userId, revision, kind, entry } })
  const expired = await tx.aiPeopleOperation.findFirst({ where: { userId }, orderBy: { revision: 'desc' },
    skip: HISTORY_LIMIT, select: { revision: true } })
  if (expired) await tx.aiPeopleOperation.deleteMany({ where: { userId, revision: { lte: expired.revision } } })
}

export function latest(tx: Tx, userId: string) {
  return tx.aiPeopleOperation.findFirst({ where: { userId }, orderBy: { revision: 'desc' } })
}

export async function historyStatus(tx: Tx, { userId, validate }: { userId: string; validate: (entry: unknown) => Promise<unknown> }) {
  const history = await tx.aiPeopleOperation.findMany({ where: { userId }, orderBy: { revision: 'desc' },
    take: HISTORY_LIMIT, select: { kind: true, createdAt: true } })
  const operation = history.length ? await latest(tx, userId) : null
  let undoConflict = null
  if (operation) {
    try { await validate(operation.entry) }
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

export function clearScopeHistory(tx: Tx, { userId, profileId }: { userId: string; profileId: string }) {
  return tx.$executeRaw`DELETE FROM ai_people_operations WHERE user_id=${userId}
    AND JSON_CONTAINS(entry, JSON_QUOTE(${profileId}), '$.profileIds')`
}

export function clearIdentityHistory(tx: Tx, { userId, identityId }: { userId: string; identityId: string }) {
  return tx.$executeRaw`DELETE FROM ai_people_operations WHERE user_id=${userId}
    AND JSON_SEARCH(entry, 'one', ${identityId}, NULL,
      '$.before.people.*.identityId', '$.after.people.*.identityId',
      '$.identities[*].before.id', '$.identities[*].after.id') IS NOT NULL`
}
