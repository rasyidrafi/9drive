import { Prisma } from '@prisma/client'
import { conflict, locked, missing, writer, type Tx } from '../people-repository.js'
import { clearIdentityHistory } from './operations.js'
import { currentRevision } from './read.js'
import type { Page } from './read-scope.js'

type Search = Page & { userId: string; query: string; revision?: number | undefined }
type DetachedIdentity = { id: string; name: string | null; hidden: boolean }
type SearchRow = { total: bigint } & (DetachedIdentity | { id: null })

function nameFilter(query: string) {
  const normalized = query.trim().toLowerCase()
  return normalized === '' ? Prisma.empty : Prisma.sql`
    AND LOCATE(CAST(${normalized} AS BINARY), CAST(LOWER(COALESCE(i.name,'')) AS BINARY))>0`
}

export async function searchDetachedIdentities(tx: Tx, options: Search) {
  const revision = await currentRevision(tx, options)
  const { userId, query, limit, offset } = options
  const rows = await tx.$queryRaw<SearchRow[]>`
    WITH detached AS (
      SELECT i.id, i.name, i.hidden FROM people_identities i WHERE i.user_id=${userId}
        AND NOT EXISTS (SELECT 1 FROM ai_clusters c WHERE c.user_id=i.user_id AND c.identity_id=i.id)
        ${nameFilter(query)}
    ), page_items AS (
      SELECT * FROM detached ORDER BY name IS NULL, name, id LIMIT ${limit} OFFSET ${offset}
    )
    SELECT totals.total, page_items.id, page_items.name, page_items.hidden
    FROM (SELECT COUNT(*) AS total FROM detached) AS totals LEFT JOIN page_items ON TRUE
    ORDER BY page_items.name IS NULL, page_items.name, page_items.id`
  return { revision, total: Number(rows[0].total), items: rows.flatMap(row => row.id === null ? [] : [
    { id: row.id, name: row.name, hidden: Boolean(row.hidden) },
  ]) }
}

export async function deleteDetachedIdentity(tx: Tx, { userId, identityId, revision }: {
  userId: string; identityId: string; revision: number
}) {
  const owner = await writer(tx, { userId, revision })
  if (!owner.enabled || !owner.indexing) throw locked()
  const identity = await tx.peopleIdentity.findFirst({ where: { userId, id: identityId }, select: { id: true } })
  if (identity === null) throw missing()
  const removed = await tx.peopleIdentity.deleteMany({ where: { userId, id: identity.id, clusters: { none: {} } } })
  if (removed.count === 0) throw conflict()
  await clearIdentityHistory(tx, { userId, identityId: identity.id })
  await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 } } })
  return { revision: revision + 1 }
}
