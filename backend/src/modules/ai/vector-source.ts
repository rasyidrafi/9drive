import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleResultSql } from './media-task-policy.js'
import type { Source } from './vector/types.js'

export const eligible = Prisma.sql`
  FROM ai_results r
  JOIN files f ON f.id = r.file_id AND f.user_id = r.user_id
  JOIN users u ON u.id = r.user_id
  JOIN ai_vector_policies p ON p.user_id = r.user_id
  JOIN ai_owner_profiles op ON op.user_id = r.user_id AND op.profile_id = r.profile_id
  WHERE f.status = 'active' AND f.deleted_at IS NULL AND ${eligibleResultSql()}
    AND u.status = 'active' AND u.role = 'admin' AND op.retain_index = TRUE
    AND op.disposition IN ('available', 'archived')
    AND ((r.task = 'image.embedding' AND p.image = TRUE) OR (r.task = 'face.analysis' AND p.face = TRUE))`

export const matchesEntry = Prisma.sql`r.id = e.result_id AND r.user_id = e.user_id AND r.profile_id = e.profile_id`

export type CurrentSource = Source & {
  scopeEpoch: number
  indexCollection?: string | null
  capturedAt?: Date | null
  frameDigests?: unknown
}

export async function loadSources(userId: string, resultIds: string[]): Promise<CurrentSource[]> {
  if (!resultIds.length) return []
  return await prisma.$queryRaw<CurrentSource[]>`
    SELECT r.id, r.user_id AS userId, r.file_id AS fileId, r.profile_id AS profileId, r.task,
           r.model_id AS modelId, r.model_revision AS modelRevision, r.result,
           r.completed_at AS completedAt, op.scope_epoch AS scopeEpoch,
           f.captured_at AS capturedAt, r.frame_digests AS frameDigests,
           (SELECT e.collection FROM ai_vector_entries e WHERE ${matchesEntry}
             AND e.state = 'indexed' AND e.source_updated_at = r.completed_at) AS indexCollection
    ${eligible} AND r.user_id = ${userId} AND r.id IN (${Prisma.join(resultIds)})`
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
      AND NOT EXISTS (SELECT 1 ${eligible} AND ${matchesEntry})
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
    ) SELECT profile_id AS profileId, state, COUNT(*) AS results, SUM(points) AS points,
      MAX(synced_at) AS lastSyncAt, MIN(sample_id) AS sampleId
      FROM entries GROUP BY profile_id, state`
}
