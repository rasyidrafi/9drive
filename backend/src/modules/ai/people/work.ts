import { Prisma, type AiPeopleScope } from '@prisma/client'
import { digest, type Tx } from '../people-repository.js'
import { eligibleResultSql } from '../media-task-policy-sql.js'
import { MATCHER_VERSION, peoplePolicyVersion } from './policy.js'
import type { Space } from '../vector/types.js'
import { scopeWhere, type ScopeEpoch, type ScopeKey } from './scope-work.js'

const RECONCILE_PAGE = 128
const FOLLOW_UP_LIMIT = 32
const MAX_PASS = 2
const MATCH_BATCH = 8
const GROUPING_RETRY_SECONDS = 300
type Work = ScopeKey & { revision: number }

export function decisionKey({ profileId, scopeEpoch }: Pick<ScopeEpoch, 'profileId' | 'scopeEpoch'>) {
  return digest([profileId, scopeEpoch, MATCHER_VERSION, peoplePolicyVersion(profileId)])
}

export function followUpRevision({ currentRevision, nextRevision, changed }: {
  currentRevision: number; nextRevision: number; changed: boolean
}) {
  return changed ? nextRevision : currentRevision
}

export async function enqueue(tx: Tx, { userId, profileId, revision, ids, pass = 0, reschedule = false }: Work & {
  ids: Iterable<string>; pass?: number; reschedule?: boolean
}) {
  if (pass > MAX_PASS) return
  const sorted = [...new Set(ids)].sort()
  const rows = pass ? sorted.slice(0, FOLLOW_UP_LIMIT) : sorted
  if (!rows.length) return
  await tx.$executeRaw`INSERT INTO ai_people_work (user_id,profile_id,face_id,revision,pass)
    SELECT a.user_id,a.profile_id,a.id,${revision},${pass}
    FROM ai_people_faces a
    JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id
      AND s.result_id=a.result_id AND s.file_id=a.file_id AND s.available=TRUE
    JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
      AND r.file_id=s.file_id AND r.completed_at=s.version AND r.task='face.analysis'
    JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    JOIN ai_owner_profiles p ON p.user_id=a.user_id AND p.profile_id=a.profile_id
      AND p.disposition='available' AND p.retain_index=TRUE
    JOIN ai_people_scopes scope ON scope.user_id=a.user_id AND scope.profile_id=a.profile_id AND scope.enabled=TRUE
    WHERE a.user_id=${userId} AND a.profile_id=${profileId} AND a.id IN (${Prisma.join(rows)})
      AND a.sample_index=-1 AND a.ignored=FALSE AND ${eligibleResultSql()}
    ON DUPLICATE KEY UPDATE ready_at=IF(${reschedule} OR VALUES(revision)>revision,CURRENT_TIMESTAMP(3),ready_at),
      revision=GREATEST(revision,VALUES(revision)), pass=LEAST(pass,VALUES(pass))`
}

export async function removePending(tx: Tx, { userId, profileId, ids }: ScopeKey & { ids: Iterable<string> }) {
  const faces = [...new Set(ids)]
  if (!faces.length) return
  await tx.aiPeopleWork.deleteMany({ where: { userId, profileId, faceId: { in: faces } } })
}

export async function scheduleDisposition(tx: Tx, options: Work & { ids: Iterable<string> }) {
  await enqueue(tx, options)
}

export async function scheduleEdit(tx: Tx, options: Work & { active: ReadonlySet<string>; ids: Iterable<string> }) {
  const ids = new Set<string>()
  for (const id of options.ids) {
    if (!options.active.has(id)) continue
    ids.add(id)
    if (ids.size > RECONCILE_PAGE) {
      // WHY: A large merge or undo must not generate an unbounded work insert inside the writer transaction.
      await tx.aiPeopleScope.update({ where: scopeWhere(options), data: { workKey: null } })
      return
    }
  }
  await enqueue(tx, { ...options, ids })
}

// WHY: Null cursor means the version sweep is complete. A retry or policy change starts at the first id.
export async function reconcile(tx: Tx, { state, key, revision }: { state: AiPeopleScope; key: string; revision: number }) {
  const { userId, profileId } = state
  if (state.workKey === key && state.cursor === null) return
  const after = state.workKey === key ? state.cursor : null
  const page = await tx.$queryRaw<{ id: string }[]>`SELECT a.id FROM ai_people_faces a
    JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id
      AND s.result_id=a.result_id AND s.file_id=a.file_id AND s.available=TRUE
    JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
      AND r.file_id=s.file_id AND r.completed_at=s.version AND r.task='face.analysis'
    JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    JOIN ai_owner_profiles p ON p.user_id=a.user_id AND p.profile_id=a.profile_id
      AND p.disposition='available' AND p.retain_index=TRUE
    WHERE a.user_id=${userId} AND a.profile_id=${profileId} AND a.sample_index=-1 AND a.ignored=FALSE
      AND a.id>${after ?? ''} AND ${eligibleResultSql()}
    ORDER BY a.id LIMIT ${RECONCILE_PAGE}`
  await enqueue(tx, { userId, profileId, revision, ids: page.map(row => row.id), reschedule: true })
  await tx.aiPeopleScope.update({ where: scopeWhere(state), data: { workKey: key,
    cursor: page.length === RECONCILE_PAGE ? page.at(-1)?.id : null } })
}

export type Target = { id: string; resultId: string; pass: number; revision: number }
export function targets(tx: Tx, { userId, profileId, space }: ScopeKey & { space: Space }) {
  return tx.$queryRaw<Target[]>`SELECT w.face_id AS id, w.pass, w.revision, a.result_id AS resultId
    FROM ai_people_work w JOIN ai_people_faces a ON a.user_id=w.user_id AND a.profile_id=w.profile_id AND a.id=w.face_id
    JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id AND s.result_id=a.result_id
      AND s.file_id=a.file_id AND s.available=TRUE
    JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
      AND r.file_id=s.file_id AND r.completed_at=s.version AND r.task='face.analysis'
    JOIN files f ON f.id=r.file_id AND f.user_id=w.user_id
    JOIN ai_owner_profiles p ON p.user_id=a.user_id AND p.profile_id=a.profile_id
      AND p.disposition='available' AND p.retain_index=TRUE
    JOIN ai_people_scopes scope ON scope.user_id=a.user_id AND scope.profile_id=a.profile_id AND scope.enabled=TRUE
    JOIN ai_vector_entries e ON e.result_id=r.id AND e.user_id=r.user_id AND e.profile_id=r.profile_id
    WHERE w.user_id=${userId} AND w.profile_id=${profileId} AND w.ready_at <= CURRENT_TIMESTAMP(3)
      AND a.sample_index=-1 AND a.ignored=FALSE AND ${eligibleResultSql()} AND e.state='indexed'
      AND e.collection=${space.collection} AND e.source_updated_at=r.completed_at
    ORDER BY w.ready_at,w.pass,w.face_id LIMIT ${MATCH_BATCH}`
}

export async function defer(tx: Tx, { userId, profileId, batch }: ScopeKey & { batch: Target[] }) {
  for (const { id, revision, pass } of batch) {
    const count = await tx.$executeRaw`UPDATE ai_people_work SET ready_at=TIMESTAMPADD(SECOND, ${GROUPING_RETRY_SECONDS}, CURRENT_TIMESTAMP(3))
      WHERE user_id=${userId} AND profile_id=${profileId} AND face_id=${id} AND revision=${revision} AND pass=${pass} AND ready_at <= CURRENT_TIMESTAMP(3)`
    if (count !== 1) throw new Error('People work was rescheduled')
  }
}

export async function claim(tx: Tx, { userId, profileId, target }: ScopeKey & { target: Target }): Promise<boolean> {
  const { id, revision, pass } = target
  // WHY: An earlier decision in this batch can enqueue a newer revision. Leave it for the next scan.
  const count = await tx.$executeRaw`DELETE w FROM ai_people_work w
    JOIN ai_people_faces a ON a.user_id=w.user_id AND a.profile_id=w.profile_id AND a.id=w.face_id
    JOIN ai_people_sources s ON s.user_id=a.user_id AND s.profile_id=a.profile_id
      AND s.result_id=a.result_id AND s.file_id=a.file_id AND s.available=TRUE
    JOIN ai_results r ON r.id=s.result_id AND r.user_id=s.user_id AND r.profile_id=s.profile_id
      AND r.file_id=s.file_id AND r.completed_at=s.version AND r.task='face.analysis'
    JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    JOIN ai_owner_profiles p ON p.user_id=a.user_id AND p.profile_id=a.profile_id
      AND p.disposition='available' AND p.retain_index=TRUE
    JOIN ai_people_scopes scope ON scope.user_id=a.user_id AND scope.profile_id=a.profile_id AND scope.enabled=TRUE
    WHERE w.user_id=${userId} AND w.profile_id=${profileId} AND w.face_id=${id}
      AND w.revision=${revision} AND w.pass=${pass} AND w.ready_at <= CURRENT_TIMESTAMP(3)
      AND a.sample_index=-1 AND a.ignored=FALSE AND ${eligibleResultSql()}`
  return count === 1
}
