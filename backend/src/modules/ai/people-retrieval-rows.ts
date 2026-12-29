import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import type { Space } from './vector/types.js'
import { peoplePolicy } from './people/policy.js'
import { isIndependent } from './people/representatives.js'
import type { Face } from './people/types.js'
import { publishedIgnoredOnlyResultSql } from './people-source-work.js'

export type RetrievalScope = { userId: string; space: Space; scopeEpoch: number; revision: number }

function eligibleResults({ userId, space }: RetrievalScope) {
  return Prisma.sql`
    r.user_id = ${userId} AND r.profile_id = ${space.profileId} AND r.task = ${space.task}
    AND r.model_id = ${space.modelId} AND r.model_revision = ${space.modelRevision}
    AND ${eligibleResultSql()}`
}

const filesJoin = Prisma.sql`JOIN files f ON f.id = r.file_id AND f.user_id = r.user_id`
function consentJoin(scope: RetrievalScope) {
  return Prisma.sql`
    JOIN ai_vector_policies v ON v.user_id = u.id AND v.face = TRUE
    JOIN ai_people_states ps ON ps.user_id = u.id AND ps.enabled = TRUE AND ps.revision = ${scope.revision}
    JOIN ai_people_scopes s0 ON s0.user_id = u.id AND s0.profile_id = ${scope.space.profileId} AND s0.enabled = TRUE
    JOIN ai_owner_profiles p ON p.user_id = s0.user_id AND p.profile_id = s0.profile_id
      AND p.disposition = 'available' AND p.retain_index = TRUE AND p.scope_epoch = ${scope.scopeEpoch}`
}

const checkpoint = Prisma.sql`e.result_id = r.id AND e.user_id = r.user_id AND e.profile_id = r.profile_id`

export async function isIndexCurrent(scope: RetrievalScope) {
  const ready = await prisma.$queryRaw<{ userId: string }[]>`
    SELECT u.id AS userId FROM users u ${consentJoin(scope)}
    WHERE u.id = ${scope.userId} AND u.status = 'active' AND u.role = 'admin' AND NOT EXISTS (
      SELECT 1 FROM ai_results r ${filesJoin}
      LEFT JOIN ai_vector_entries e ON ${checkpoint}
      LEFT JOIN ai_people_sources s ON s.result_id = r.id AND s.user_id = r.user_id
        AND s.profile_id = r.profile_id AND s.file_id = r.file_id
      WHERE ${eligibleResults(scope)} AND NOT ${publishedIgnoredOnlyResultSql()} AND (
        e.result_id IS NULL OR e.source_updated_at <> r.completed_at OR e.collection <> ${scope.space.collection}
        OR e.state <> 'indexed' OR s.result_id IS NULL OR s.version <> r.completed_at OR s.available = FALSE
      )
    )`
  return ready.length === 1
}

function currentFaces(scope: RetrievalScope, join = Prisma.empty) {
  return Prisma.sql`
    FROM ai_people_faces o
    JOIN ai_people_sources s ON s.result_id = o.result_id AND s.user_id = o.user_id
      AND s.profile_id = o.profile_id AND s.file_id = o.file_id AND s.available = TRUE
    JOIN ai_results r ON r.id = s.result_id AND r.user_id = s.user_id
      AND r.profile_id = s.profile_id AND r.file_id = s.file_id AND r.completed_at = s.version
    JOIN ai_vector_entries e ON ${checkpoint} AND e.source_updated_at = r.completed_at
      AND e.collection = ${scope.space.collection} AND e.state = 'indexed'
    JOIN users u ON u.id = r.user_id AND u.status = 'active' AND u.role = 'admin'
    ${filesJoin} ${consentJoin(scope)} ${join}
    WHERE ${eligibleResults(scope)} AND o.user_id = ${scope.userId} AND o.profile_id = ${scope.space.profileId}`
}

const faceColumns = Prisma.sql`
  o.id, o.result_id AS resultId, o.file_id AS fileId, o.slot, o.profile_id AS space, o.cluster_id AS personId,
  o.confirmed, o.core, o.quality, o.evidence_key AS evidenceKey, o.frames, o.suggestion,
  o.alternative, o.skipped, o.ignored,
  COALESCE((SELECT JSON_ARRAYAGG(rej.cluster_id) FROM ai_people_rejections rej
    WHERE rej.user_id = o.user_id AND rej.profile_id = o.profile_id AND rej.face_id = o.id), JSON_ARRAY()) AS rejected`

function readFaces<T extends Face>(rows: T[]): T[] {
  return rows.map((row) => ({
    ...row,
    confirmed: Boolean(row.confirmed),
    core: Boolean(row.core),
    skipped: Boolean(row.skipped), ignored: Boolean(row.ignored),
    rejected: [...row.rejected].sort(),
  }))
}

export async function readResultFaces(scope: RetrievalScope, resultIds: string[]) {
  if (resultIds.length === 0) return []
  return readFaces(await prisma.$queryRaw<Face[]>`
    SELECT ${faceColumns} ${currentFaces(scope)} AND o.sample_index=-1 AND o.result_id IN (${Prisma.join(resultIds)})
    ORDER BY o.result_id, o.slot`)
}

export async function readFileFaces(scope: RetrievalScope, { fileIds, limit }: { fileIds: string[]; limit: number }) {
  if (fileIds.length === 0) return []
  return readFaces(await prisma.$queryRaw<Face[]>`
    SELECT ${faceColumns} ${currentFaces(scope)} AND NOT o.ignored AND o.file_id IN (${Prisma.join(fileIds)})
    ORDER BY o.id LIMIT ${limit}`)
}

// WHY: A search saturated with peripheral members must not crowd out the decision-bearing rows.
export async function readDecisionSet(scope: RetrievalScope, { identities, observations }: {
  identities: number; observations: number
}) {
  const people = await prisma.$queryRaw<{ id: string }[]>`SELECT DISTINCT o.cluster_id AS id ${currentFaces(scope)}
    AND o.sample_index=-1 AND NOT o.ignored AND o.cluster_id IS NOT NULL AND (o.confirmed OR o.core) AND NOT o.skipped
    ORDER BY o.cluster_id LIMIT ${identities + 1}`
  if (people.length > identities) return
  const others = await prisma.$queryRaw<Face[]>`SELECT ${faceColumns} ${currentFaces(scope)} AND o.sample_index=-1 AND NOT o.ignored AND (
    (o.cluster_id IS NULL AND NOT o.skipped AND o.quality >= ${peoplePolicy().minimumQuality}) OR
    EXISTS (SELECT 1 FROM ai_people_rejections rej WHERE rej.user_id=o.user_id AND rej.profile_id=o.profile_id AND rej.face_id=o.id))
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
      if (group.length >= peoplePolicy().representatives || !group.every((ref) => isIndependent(ref, face))) continue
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
  const rejectionJoin = Prisma.sql`JOIN ai_people_rejections rej ON rej.user_id = o.user_id
    AND rej.profile_id = o.profile_id AND rej.face_id = o.id`
  // WHY: Bound reference candidates by person without truncating the veto list of any returned face.
  const rows = await prisma.$queryRaw<ReferenceRow[]>`
    WITH positives AS (
      SELECT o.id, o.cluster_id, o.confirmed, o.quality, ROW_NUMBER() OVER (
        PARTITION BY o.cluster_id, ${evidenceSource}
        ORDER BY o.confirmed DESC, o.quality DESC, o.id
      ) AS sourceRank
      ${currentFaces(scope)} AND o.sample_index=-1 AND NOT o.ignored AND o.cluster_id IN (${ids})
        AND (o.confirmed OR o.core) AND NOT o.skipped
        AND NOT EXISTS (SELECT 1 FROM ai_people_rejections rej
          WHERE rej.user_id = o.user_id AND rej.profile_id = o.profile_id AND rej.cluster_id = o.cluster_id AND rej.face_id = o.id)
    ), negatives AS (
      SELECT o.id, rej.cluster_id, o.quality, ROW_NUMBER() OVER (
        PARTITION BY rej.cluster_id, ${evidenceSource} ORDER BY o.quality DESC, o.id
      ) AS sourceRank
      ${currentFaces(scope, rejectionJoin)} AND o.sample_index=-1 AND NOT o.ignored AND rej.cluster_id IN (${ids})
        AND o.quality >= ${peoplePolicy().coreQuality}
    ), ranked AS (
      SELECT id, cluster_id, FALSE AS isNegative, ROW_NUMBER() OVER (
        PARTITION BY cluster_id ORDER BY confirmed DESC, quality DESC, id
      ) AS personRank FROM positives WHERE sourceRank = 1
      UNION ALL
      SELECT id, cluster_id, TRUE AS isNegative, ROW_NUMBER() OVER (
        PARTITION BY cluster_id ORDER BY quality DESC, id
      ) AS personRank FROM negatives WHERE sourceRank = 1
      ) SELECT ${faceColumns}, (NOT ranked.isNegative AND c.provisional) AS provisional,
        IF(ranked.isNegative, ranked.cluster_id, NULL) AS negativeFor
      FROM ranked JOIN ai_people_faces o ON o.id = ranked.id AND o.user_id = ${scope.userId}
      JOIN ai_clusters c ON c.id = ranked.cluster_id AND c.user_id = o.user_id AND c.profile_id = o.profile_id
      WHERE o.profile_id = ${scope.space.profileId} AND ranked.personRank <= ${peoplePolicy().representatives * 2}
      ORDER BY ranked.isNegative, ranked.cluster_id, ranked.personRank`
  return selectReferences(readFaces(rows).map((row) => ({ ...row, provisional: Boolean(row.provisional) })))
}
