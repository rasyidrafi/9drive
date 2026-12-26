import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleMediaSql } from './media-task-policy.js'
import type { Source, Space } from './vector/types.js'

// WHY: One SQL snapshot binds results to current ownership, admin status and consent.
const eligible = Prisma.sql`
  FROM ai_jobs j
  JOIN files f ON f.id = j.file_id AND f.user_id = j.user_id
  JOIN users u ON u.id = j.user_id
  JOIN ai_vector_policies p ON p.user_id = j.user_id
  WHERE j.status = 'completed' AND f.status = 'active' AND f.deleted_at IS NULL
    AND ${eligibleMediaSql()} AND u.status = 'active' AND u.role = 'admin'
    AND ((j.task = 'image.embedding' AND p.image = TRUE) OR (j.task = 'face.analysis' AND p.face = TRUE))`

export type CurrentSource = Source & {
  updatedAt: Date
  capturedAt?: Date | null
  frameDigests?: unknown
}
export async function loadSources(userId: string, jobIds: string[]): Promise<CurrentSource[]> {
  if (!jobIds.length) return []
  return await prisma.$queryRaw<CurrentSource[]>`
    SELECT j.id, j.user_id AS userId, j.file_id AS fileId, j.task, j.model_id AS modelId,
           j.model_revision AS modelRevision, j.result, j.updated_at AS updatedAt,
           f.captured_at AS capturedAt, j.frame_digests AS frameDigests
    ${eligible} AND j.user_id = ${userId} AND j.id IN (${Prisma.join(jobIds)})`
}

// WHY: Cascades, Trash, demotion and consent withdrawal all remove jobs from desired state.
function desired(spaces: Space[], userId?: string) {
  const profiles = spaces.map(
    (space) =>
      Prisma.sql`(j.task = ${space.task} AND j.model_id = ${space.modelId} AND j.model_revision = ${space.modelRevision})`,
  )
  return Prisma.sql`SELECT j.id, j.user_id, j.updated_at ${eligible}
    AND (${Prisma.join(profiles, ' OR ')}) ${userId !== undefined && userId !== '' ? Prisma.sql`AND j.user_id = ${userId}` : Prisma.empty}`
}

export type Work = { id: string; userId: string }
export async function pendingWork(
  spaces: Space[],
  { after, size }: { after: string; size: number },
) {
  return await prisma.$queryRaw<Work[]>`
    WITH wanted AS (${desired(spaces)})
    SELECT w.id, w.user_id AS userId FROM wanted w LEFT JOIN ai_vector_entries e ON w.id = e.job_id
    WHERE w.id > ${after} AND (e.job_id IS NULL OR e.state = 'pending' OR e.user_id <> w.user_id OR
      e.source_updated_at <> w.updated_at OR e.synced_at < UTC_TIMESTAMP(3) - INTERVAL 1 DAY)
    UNION ALL
    SELECT e.job_id AS id, e.user_id AS userId FROM ai_vector_entries e LEFT JOIN wanted w ON w.id = e.job_id
    WHERE e.job_id > ${after} AND w.id IS NULL
    ORDER BY id LIMIT ${size}`
}

export async function progress(spaces: Space[], userId: string) {
  const rows = await prisma.$queryRaw<
    { state: string; jobs: bigint; points: Prisma.Decimal | null; lastSyncAt: Date | null }[]
  >`
    WITH wanted AS (${desired(spaces, userId)}), entries AS (
      SELECT IF(e.source_updated_at = w.updated_at, e.state, 'pending') AS state, e.points, e.synced_at
      FROM wanted w LEFT JOIN ai_vector_entries e ON w.id = e.job_id AND e.user_id = w.user_id
      UNION ALL
      SELECT 'pending', 0, NULL FROM ai_vector_entries e LEFT JOIN wanted w ON w.id = e.job_id
      WHERE e.user_id = ${userId} AND w.id IS NULL
    ) SELECT state, COUNT(*) AS jobs, SUM(points) AS points, MAX(synced_at) AS lastSyncAt FROM entries GROUP BY state`
  const stats = { indexed: 0, pending: 0, failed: 0, points: 0, lastSyncAt: null as Date | null }
  for (const row of rows) {
    if (row.state !== 'pending') {
      stats.points += Number(row.points)
      if (row.lastSyncAt && (!stats.lastSyncAt || row.lastSyncAt > stats.lastSyncAt))
        stats.lastSyncAt = row.lastSyncAt
    }
    if (row.state === 'indexed') stats.indexed = Number(row.jobs)
    else if (row.state === 'failed') stats.failed = Number(row.jobs)
    else stats.pending += Number(row.jobs)
  }
  return stats
}
