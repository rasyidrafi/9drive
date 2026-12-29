import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import { vectorPointId } from './vector/points.js'
import { MAX_EXCLUDED_POINT_IDS, type Space, type Source } from './vector/types.js'

export const MAX_IGNORED_SCAN_COUNT = 20_000
export const MAX_IGNORED_POINT_IDS = MAX_EXCLUDED_POINT_IDS + 1
const MAX_IGNORED_RESULT_ID_LENGTH = 256

function vectorScope(retention: boolean) {
  return Prisma.sql`
  FROM ai_results r
  JOIN files f ON f.id = r.file_id AND f.user_id = r.user_id
  JOIN users u ON u.id = r.user_id
  JOIN ai_vector_policies p ON p.user_id = r.user_id
  JOIN ai_owner_profiles op ON op.user_id = r.user_id AND op.profile_id = r.profile_id
  WHERE f.status = 'active' AND f.deleted_at IS NULL AND ${eligibleResultSql({ retention })}
    AND u.status = 'active' AND u.role = 'admin' AND op.retain_index = TRUE
    AND op.disposition IN ('available', 'archived')
    AND ((r.task = 'image.embedding' AND p.image = TRUE) OR (r.task = 'face.analysis' AND p.face = TRUE))`

}

export const eligible = vectorScope(false)
// WHY: Retirement alone hides results but does not erase a retained index. Revocation and source deletion still do.
export const retained = vectorScope(true)
export const matchesEntry = Prisma.sql`r.id = e.result_id AND r.user_id = e.user_id AND r.profile_id = e.profile_id`

export type CurrentSource = Source & {
  scopeEpoch: number
  indexCollection?: string | null
  capturedAt?: Date | null
  frameDigests?: unknown
}

export async function loadSources(userId: string, resultIds: string[]): Promise<CurrentSource[]> {
  return await loadSourcesTx(prisma, { userId, resultIds })
}

export async function loadSourcesTx(tx: Prisma.TransactionClient, { userId, resultIds }: { userId: string; resultIds: string[] }): Promise<CurrentSource[]> {
  if (!resultIds.length) return []
  return await tx.$queryRaw<CurrentSource[]>`
    SELECT r.id, r.user_id AS userId, r.file_id AS fileId, r.profile_id AS profileId, r.task,
           r.model_id AS modelId, r.model_revision AS modelRevision, r.result,
           r.completed_at AS completedAt, op.scope_epoch AS scopeEpoch,
           f.captured_at AS capturedAt, r.frame_digests AS frameDigests,
           (SELECT e.collection FROM ai_vector_entries e WHERE ${matchesEntry}
             AND e.state = 'indexed' AND e.source_updated_at = r.completed_at) AS indexCollection
    ${eligible} AND r.user_id = ${userId} AND r.id IN (${Prisma.join(resultIds)})`
}

function validIgnoredPointScope(points: readonly { resultId: string; slot: number }[]) {
  return points.length <= MAX_EXCLUDED_POINT_IDS && points.every(({ resultId, slot }) =>
    typeof resultId === 'string' && resultId.length > 0 && resultId.length <= MAX_IGNORED_RESULT_ID_LENGTH &&
    resultId.trim() === resultId && !/[\u0000-\u001f\u007f]/.test(resultId) &&
    Number.isSafeInteger(slot) && slot >= 0)
}

export async function readIgnoredPointIds(
  { userId, space, points }: {
    userId: string
    space: Space
    points?: readonly { resultId: string; slot: number }[]
  },
  limit: number,
): Promise<string[]> {
  if (space.task !== 'face.analysis' || (points && points.length === 0)) return []
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_IGNORED_POINT_IDS)
    throw new Error('Invalid ignored point limit')
  if (points && !validIgnoredPointScope(points))
    throw new Error('Invalid ignored point scope')

  const pointScope = points === undefined
    ? Prisma.empty
    : Prisma.sql`AND (${Prisma.join(points.map(({ resultId, slot }) =>
        Prisma.sql`(a.result_id = ${resultId} AND a.slot = ${slot})`), ' OR ')})`
  const rows = await prisma.$queryRaw<{ resultId: string; slot: number }[]>`
    SELECT a.result_id AS resultId, a.slot
    FROM ai_people_faces a
    JOIN (
      SELECT r.id, r.user_id, r.profile_id ${eligible}
        AND r.user_id = ${userId} AND r.profile_id = ${space.profileId}
    ) current ON current.id = a.result_id AND current.user_id = a.user_id AND current.profile_id = a.profile_id
    WHERE a.user_id = ${userId} AND a.profile_id = ${space.profileId}
      AND a.sample_index = -1 AND a.ignored = TRUE ${pointScope}
    ORDER BY a.result_id, a.slot LIMIT ${limit}`
  return rows.slice(0, limit).map(({ resultId, slot }) => vectorPointId(resultId, slot))
}

export async function demandedProfiles() {
  return await prisma.$queryRaw<{ profileId: string }[]>`SELECT DISTINCT r.profile_id AS profileId ${eligible}`
}

export type Work = { id: string; userId: string; profileId: string }
type Page = { after: string; size: number }

export async function pendingWork(profileIds: string[], { after, size }: Page) {
  if (!profileIds.length) return []
  return await prisma.$queryRaw<Work[]>`
    WITH wanted AS (
      SELECT r.id, r.user_id, r.profile_id, r.completed_at ${eligible}
      AND r.profile_id IN (${Prisma.join(profileIds)}) AND r.id > ${after}
    )
    SELECT w.id, w.user_id AS userId, w.profile_id AS profileId
    FROM wanted w LEFT JOIN ai_vector_entries e ON w.id = e.result_id
    WHERE e.result_id IS NULL OR e.state IN ('pending', 'cleanup') OR e.source_updated_at <> w.completed_at
      OR e.synced_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY
    ORDER BY w.id LIMIT ${size}`
}

export async function cleanupWork({ after, size, backoff }: Page & { backoff: string[] }) {
  return await prisma.$queryRaw<Work[]>`
    SELECT e.result_id AS id, e.user_id AS userId, e.profile_id AS profileId FROM ai_vector_entries e
    WHERE e.result_id > ${after}
      ${backoff.length ? Prisma.sql`AND e.profile_id NOT IN (${Prisma.join(backoff)})` : Prisma.empty}
      AND NOT EXISTS (SELECT 1 ${retained} AND ${matchesEntry})
    ORDER BY e.result_id LIMIT ${size}`
}

export function progress(userId: string, options: { profileId?: string; db?: Prisma.TransactionClient } = {}) {
  const { profileId, db = prisma } = options
  const wantedScope = profileId === undefined ? Prisma.empty : Prisma.sql`AND r.profile_id = ${profileId}`
  const entryScope = profileId === undefined ? Prisma.empty : Prisma.sql`AND e.profile_id = ${profileId}`
  return db.$queryRaw<{
    profileId: string; state: string; results: bigint; points: Prisma.Decimal | null;
    lastSyncAt: Date | null; sampleId: string | null
  }[]>`
    WITH wanted AS (SELECT r.id, r.user_id, r.profile_id, r.completed_at ${eligible} AND r.user_id = ${userId} ${wantedScope}), entries AS (
      SELECT w.profile_id, IF(e.source_updated_at = w.completed_at AND e.state <> 'cleanup', e.state, 'pending') AS state,
        IF(e.source_updated_at = w.completed_at AND e.state = 'indexed', e.points, 0) AS points, e.synced_at,
        IF(e.source_updated_at = w.completed_at AND e.state = 'indexed' AND e.points > 0, w.id, NULL) AS sample_id
      FROM wanted w LEFT JOIN ai_vector_entries e ON w.id = e.result_id AND e.user_id = w.user_id AND e.profile_id = w.profile_id
      UNION ALL
      SELECT e.profile_id, 'cleanup', 0, NULL, NULL FROM ai_vector_entries e LEFT JOIN wanted w ON w.id = e.result_id
      WHERE e.user_id = ${userId} AND w.id IS NULL ${entryScope}
        AND NOT EXISTS (SELECT 1 FROM ai_profiles p WHERE p.id=e.profile_id AND p.retired_at IS NOT NULL)
    ) SELECT profile_id AS profileId, state, COUNT(*) AS results, SUM(points) AS points,
      MAX(synced_at) AS lastSyncAt, MIN(sample_id) AS sampleId
      FROM entries GROUP BY profile_id, state`
}
