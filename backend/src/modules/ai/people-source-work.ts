import { hintVisibleCovers } from './people-thumbnail-hints.js'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import { insertSources, type Tx } from './people-repository.js'
import { loadSources } from './vector-source.js'
import type { Space } from './vector/types.js'
import { lockWorkScope, scopeWhere, type ScopeKey, type WorkSnapshot } from './people/scope-work.js'
import { observe } from './people/sync-observations.js'
import { decisionKey, enqueue, reconcile } from './people/work.js'

const INGEST_BATCH = 32
const AVAILABILITY_PAGE_SIZE = 16
const readCommitted = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
type MatchScope = ScopeKey & { space: Space }

const sourceFiles = Prisma.sql`FROM ai_people_sources s
  JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
    AND r.file_id=s.file_id AND r.completed_at=s.version
  JOIN files f ON f.id=r.file_id AND f.user_id=s.user_id`

export async function reconcileAvailability(scope: ScopeKey, database: typeof prisma = prisma) {
  const { userId, profileId } = scope
  const eligible = Prisma.sql`COALESCE(${eligibleResultSql()}, FALSE)`
  const changed = await database.$queryRaw<{ id: string }[]>`SELECT r.id ${sourceFiles}
    WHERE s.user_id=${userId} AND s.profile_id=${profileId} AND s.available<>${eligible}
    ORDER BY s.result_id LIMIT ${INGEST_BATCH}`
  if (!changed.length) return false
  await database.$transaction(async tx => {
    const ids = Prisma.join(changed.map(row => row.id))
    const updated = await tx.$executeRaw`UPDATE ai_people_sources s
      JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
        AND r.file_id=s.file_id AND r.completed_at=s.version
      JOIN files f ON f.id=r.file_id AND f.user_id=s.user_id SET s.available=${eligible}
      WHERE s.user_id=${userId} AND s.profile_id=${profileId} AND s.result_id IN (${ids}) AND s.available<>${eligible}`
    if (!updated) return
    await tx.$executeRaw`DELETE w FROM ai_people_work w
      JOIN ai_people_faces a ON a.user_id=w.user_id AND a.profile_id=w.profile_id AND a.id=w.face_id
      JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id AND s.result_id=a.result_id
      WHERE w.user_id=${userId} AND w.profile_id=${profileId} AND s.available=FALSE AND s.result_id IN (${ids})`
    await tx.aiPeopleState.updateMany({ where: { userId }, data: { revision: { increment: 1 } } })
    await tx.aiPeopleScope.updateMany({ where: { userId, profileId }, data: { workKey: null } })
  }, readCommitted)
  return true
}

export async function reconcileAvailabilityPage(after: ScopeKey, database: typeof prisma = prisma) {
  const eligible = Prisma.sql`COALESCE(${eligibleResultSql()}, FALSE)`
  const scopes = await database.$queryRaw<ScopeKey[]>`SELECT DISTINCT s.user_id AS userId, s.profile_id AS profileId
    ${sourceFiles} WHERE s.available<>${eligible}
      AND (s.user_id>${after.userId} OR (s.user_id=${after.userId} AND s.profile_id>${after.profileId}))
    ORDER BY s.user_id,s.profile_id LIMIT ${AVAILABILITY_PAGE_SIZE}`
  for (const scope of scopes) {
    try { await reconcileAvailability(scope, database) }
    catch { console.warn('{"event":"ai_people_source_availability_unavailable"}') }
  }
  return {
    count: scopes.length,
    after: scopes.length === AVAILABILITY_PAGE_SIZE ? scopes.at(-1) ?? after : { userId: '', profileId: '' },
  }
}

export function publishedIgnoredOnlyResultSql() {
  return Prisma.sql`(s.result_id IS NOT NULL AND s.version=r.completed_at
    AND EXISTS (SELECT 1 FROM ai_people_faces ignored_face
      WHERE ignored_face.user_id=r.user_id AND ignored_face.profile_id=r.profile_id AND ignored_face.result_id=r.id
        AND ignored_face.sample_index=-1 AND ignored_face.ignored=TRUE)
    AND NOT EXISTS (SELECT 1 FROM ai_people_faces active_face
      WHERE active_face.user_id=r.user_id AND active_face.profile_id=r.profile_id AND active_face.result_id=r.id
        AND active_face.sample_index=-1 AND active_face.ignored=FALSE))`
}

function currentResults({ userId, profileId }: ScopeKey) {
  return Prisma.sql`FROM ai_results r JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    JOIN ai_owner_profiles p ON p.user_id=r.user_id AND p.profile_id=r.profile_id
      AND p.disposition='available' AND p.retain_index=TRUE
    LEFT JOIN ai_people_sources s ON s.user_id=r.user_id AND s.profile_id=r.profile_id AND s.result_id=r.id AND s.file_id=r.file_id
    LEFT JOIN ai_vector_entries e ON e.user_id=r.user_id AND e.profile_id=r.profile_id AND e.result_id=r.id
    WHERE r.user_id=${userId} AND r.profile_id=${profileId} AND r.task='face.analysis' AND ${eligibleResultSql()}
      AND NOT ${publishedIgnoredOnlyResultSql()}`
}

const missing = Prisma.sql`(s.result_id IS NULL OR s.version<>r.completed_at)`
function unready(space: Space) {
  return Prisma.sql`(s.available=FALSE OR e.result_id IS NULL OR e.source_updated_at<>r.completed_at
    OR e.collection<>${space.collection} OR e.state<>'indexed')`
}

export async function indexingStatus(tx: Tx, scope: MatchScope) {
  const [row] = await tx.$queryRaw<{ pending: bigint; failed: bigint }[]>`
    SELECT COUNT(*) AS pending, COUNT(IF(e.state='failed',1,NULL)) AS failed
    ${currentResults(scope)} AND (${missing} OR ${unready(scope.space)})`
  return { pendingIndex: Number(row.pending), failed: Number(row.failed) }
}

export async function hasIncompleteIndex(tx: Tx, scope: MatchScope) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT r.id ${currentResults(scope)}
    AND (${missing} OR ${unready(scope.space)}) LIMIT 1`
  return rows.length > 0
}

async function ingestRows({ userId, profileId, scopeEpoch, space }: WorkSnapshot & { space: Space }) {
  const results = await prisma.$queryRaw<{ id: string }[]>`SELECT r.id ${currentResults({ userId, profileId })} AND ${missing}
    ORDER BY r.id LIMIT ${INGEST_BATCH}`
  const sources = await loadSources(userId, results.map(row => row.id))
  return sources.filter(source => source.profileId === profileId && source.scopeEpoch === scopeEpoch).map(source => ({
    userId, profileId, resultId: source.id, version: source.completedAt,
    faces: observe(space, source).map(({ face }) => face),
  }))
}

export async function prepare(scope: WorkSnapshot & { space: Space }) {
  const { userId, profileId, revision } = scope
  const key = decisionKey(scope)
  const rows = await ingestRows(scope)
  const prepared = await prisma.$transaction(async tx => {
    const state = await lockWorkScope(tx, scope)
    if (!state) return true
    if (!rows.length && key === state.workKey && state.cursor === null) return false
    await insertSources(tx, rows)
    await reconcile(tx, { state, key, revision: rows.length ? revision + 1 : revision })
    if (rows.length) {
      await enqueue(tx, { userId, profileId, revision: revision + 1, ids: rows.flatMap(row => row.faces.map(face => face.id)) })
      await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 } } })
      await tx.aiPeopleScope.update({ where: scopeWhere(scope), data: { lastSyncAt: new Date(), failed: false } })
    }
    return true
  }, readCommitted)
  if (prepared && rows.length) hintVisibleCovers(userId, rows.flatMap(row => row.faces.map(face => face.id)))
  return prepared
}
