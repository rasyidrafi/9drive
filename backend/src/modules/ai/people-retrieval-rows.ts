import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleMediaSql } from './media-task-policy.js'
import type { Space } from './vector/types.js'
import { POLICY } from './people/policy.js'
import { isIndependent } from './people/representatives.js'
import type { Face } from './people/types.js'

export type RetrievalScope = { userId: string; space: Space }

function eligibleJobs({ userId, space }: RetrievalScope) {
  return Prisma.sql`
    j.user_id = ${userId} AND j.status = 'completed' AND j.task = ${space.task}
    AND j.model_id = ${space.modelId} AND j.model_revision = ${space.modelRevision}
    AND f.status = 'active' AND f.deleted_at IS NULL AND ${eligibleMediaSql()}`
}

const filesJoin = Prisma.sql`JOIN files f ON f.id = j.file_id AND f.user_id = j.user_id`
const consentJoin = Prisma.sql`
  JOIN users u ON u.id = j.user_id AND u.status = 'active' AND u.role = 'admin'
  JOIN ai_vector_policies v ON v.user_id = j.user_id AND v.face = TRUE
  JOIN ai_people_states ps ON ps.user_id = j.user_id AND ps.enabled = TRUE`

export async function isIndexCurrent(scope: RetrievalScope) {
  const ready = await prisma.$queryRaw<{ userId: string }[]>`
    SELECT u.id AS userId FROM users u
    JOIN ai_vector_policies v ON v.user_id = u.id AND v.face = TRUE
    JOIN ai_people_states ps ON ps.user_id = u.id AND ps.enabled = TRUE
    WHERE u.id = ${scope.userId} AND u.status = 'active' AND u.role = 'admin' AND NOT EXISTS (
      SELECT 1 FROM ai_jobs j ${filesJoin}
      LEFT JOIN ai_vector_entries e ON e.job_id = j.id AND e.user_id = j.user_id
      LEFT JOIN ai_people_sources s ON s.job_id = j.id AND s.user_id = j.user_id
      WHERE ${eligibleJobs(scope)} AND (
        e.job_id IS NULL OR e.source_updated_at <> j.updated_at OR e.collection <> ${scope.space.collection}
        OR e.state <> 'indexed' OR s.job_id IS NULL OR s.version <> j.updated_at OR s.space <> ${scope.space.collection}
      )
    )`
  return ready.length === 1
}

function currentFaces(scope: RetrievalScope, join = Prisma.empty) {
  return Prisma.sql`
    FROM ai_people_faces o
    JOIN ai_people_sources s ON s.job_id = o.job_id AND s.user_id = o.user_id
    JOIN ai_jobs j ON j.id = s.job_id AND j.user_id = s.user_id AND j.updated_at = s.version
    ${filesJoin} ${consentJoin} ${join}
    WHERE ${eligibleJobs(scope)} AND o.user_id = ${scope.userId} AND o.space = ${scope.space.collection}`
}

const faceColumns = Prisma.sql`
  o.id, o.job_id AS jobId, o.file_id AS fileId, o.slot, o.space, o.person_id AS personId,
  o.confirmed, o.core, o.quality, o.evidence_key AS evidenceKey, o.frames, o.suggestion,
  o.alternative, o.skipped,
  COALESCE((SELECT JSON_ARRAYAGG(r.person_id) FROM ai_people_rejections r
    WHERE r.user_id = o.user_id AND r.face_id = o.id), JSON_ARRAY()) AS rejected`

function readFaces<T extends Face>(rows: T[]): T[] {
  return rows.map((row) => ({
    ...row,
    confirmed: Boolean(row.confirmed),
    core: Boolean(row.core),
    skipped: Boolean(row.skipped),
    rejected: [...row.rejected].sort(),
  }))
}

export async function readJobFaces(scope: RetrievalScope, jobIds: string[]) {
  if (jobIds.length === 0) return []
  return readFaces(await prisma.$queryRaw<Face[]>`
    SELECT ${faceColumns} ${currentFaces(scope)} AND o.job_id IN (${Prisma.join(jobIds)})
    ORDER BY o.job_id, o.slot`)
}

export async function readFileFaces(scope: RetrievalScope, { fileIds, limit }: { fileIds: string[]; limit: number }) {
  if (fileIds.length === 0) return []
  return readFaces(await prisma.$queryRaw<Face[]>`
    SELECT ${faceColumns} ${currentFaces(scope)} AND o.file_id IN (${Prisma.join(fileIds)})
    ORDER BY o.id LIMIT ${limit}`)
}

// WHY: A search saturated with peripheral members must not crowd out the decision-bearing rows.
export async function readDecisionSet(scope: RetrievalScope, { identities, observations }: {
  identities: number; observations: number
}) {
  const people = await prisma.$queryRaw<{ id: string }[]>`SELECT DISTINCT o.person_id AS id ${currentFaces(scope)}
    AND o.person_id IS NOT NULL AND (o.confirmed OR o.core) AND NOT o.skipped
    ORDER BY o.person_id LIMIT ${identities + 1}`
  if (people.length > identities) return
  const others = await prisma.$queryRaw<Face[]>`SELECT ${faceColumns} ${currentFaces(scope)} AND (
    (o.person_id IS NULL AND NOT o.skipped AND o.quality >= ${POLICY.minimumQuality}) OR
    EXISTS (SELECT 1 FROM ai_people_rejections r WHERE r.user_id=o.user_id AND r.face_id=o.id))
    ORDER BY o.id LIMIT ${observations + 1}`
  if (others.length > observations) return
  const anchors = await readAnchors(scope, people.map(row => row.id))
  if (people.some(row => !anchors.some(face => face.personId === row.id))) return
  return [...new Map([...readFaces(others), ...anchors].map(face => [face.id, face])).values()]
}

type Anchor = Face & { provisional: boolean }
type ReferenceRow = Anchor & { negativeFor: string | null }

function selectReferences(rows: ReferenceRow[]): Anchor[] {
  const negatives = new Map<string, Face[]>()
  const references = new Map<string, Anchor>()
  for (const { negativeFor, ...face } of rows) {
    if (negativeFor !== null) {
      const group = negatives.get(negativeFor) ?? []
      if (group.length >= POLICY.representatives || !group.every((ref) => isIndependent(ref, face))) continue
      group.push(face)
      negatives.set(negativeFor, group)
    }
    if (face.provisional || !references.has(face.id)) references.set(face.id, face)
  }
  return [...references.values()]
}

export async function readAnchors(scope: RetrievalScope, personIds: string[]): Promise<Anchor[]> {
  if (personIds.length === 0) return []
  const ids = Prisma.join(personIds)
  const evidenceSource = Prisma.sql`COALESCE(NULLIF(SUBSTRING_INDEX(o.evidence_key, ':', 1), ''), o.file_id)`
  const rejectionJoin = Prisma.sql`JOIN ai_people_rejections r ON r.user_id = o.user_id AND r.face_id = o.id`
  // WHY: Bound reference candidates by person without truncating the veto list of any returned face.
  const rows = await prisma.$queryRaw<ReferenceRow[]>`
    WITH positives AS (
      SELECT o.id, o.person_id, o.confirmed, o.quality, ROW_NUMBER() OVER (
        PARTITION BY o.person_id, ${evidenceSource}
        ORDER BY o.confirmed DESC, o.quality DESC, o.id
      ) AS sourceRank
      ${currentFaces(scope)} AND o.person_id IN (${ids})
        AND (o.confirmed OR o.core) AND NOT o.skipped
        AND NOT EXISTS (SELECT 1 FROM ai_people_rejections r
          WHERE r.user_id = o.user_id AND r.person_id = o.person_id AND r.face_id = o.id)
    ), negatives AS (
      SELECT o.id, r.person_id, o.quality, ROW_NUMBER() OVER (
        PARTITION BY r.person_id, ${evidenceSource} ORDER BY o.quality DESC, o.id
      ) AS sourceRank
      ${currentFaces(scope, rejectionJoin)} AND r.person_id IN (${ids})
        AND o.quality >= ${POLICY.coreQuality}
    ), ranked AS (
      SELECT id, person_id, FALSE AS isNegative, ROW_NUMBER() OVER (
        PARTITION BY person_id ORDER BY confirmed DESC, quality DESC, id
      ) AS personRank FROM positives WHERE sourceRank = 1
      UNION ALL
      SELECT id, person_id, TRUE AS isNegative, ROW_NUMBER() OVER (
        PARTITION BY person_id ORDER BY quality DESC, id
      ) AS personRank FROM negatives WHERE sourceRank = 1
    ) SELECT ${faceColumns}, (NOT ranked.isNegative AND p.provisional) AS provisional,
        IF(ranked.isNegative, ranked.person_id, NULL) AS negativeFor
      FROM ranked JOIN ai_people_faces o ON o.id = ranked.id AND o.user_id = ${scope.userId}
      JOIN ai_people p ON p.id = ranked.person_id AND p.user_id = o.user_id
      WHERE ranked.personRank <= ${POLICY.representatives * 2}
      ORDER BY ranked.isNegative, ranked.person_id, ranked.personRank`
  return selectReferences(readFaces(rows).map((row) => ({ ...row, provisional: Boolean(row.provisional) })))
}
