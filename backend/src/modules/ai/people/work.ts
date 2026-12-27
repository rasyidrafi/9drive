import { Prisma, type AiPeopleState } from '@prisma/client'
import { digest, type Tx } from '../people-repository.js'
import { eligibleMediaSql } from '../media-task-policy.js'
import type { PeopleConfig } from './config.js'
import { MATCHER_VERSION, POLICY_VERSION } from './policy.js'

const RECONCILE_PAGE = 128
const FOLLOW_UP_LIMIT = 32
const MAX_PASS = 2
const MATCH_BATCH = 8
const GROUPING_RETRY_SECONDS = 300
type Owner = Pick<AiPeopleState, 'userId' | 'revision'>

export function decisionKey(config: PeopleConfig) {
  return digest([MATCHER_VERSION, POLICY_VERSION, config.spaces.map(({ collection }) => collection)])
}

export async function enqueue(tx: Tx, { userId, revision, ids, pass = 0 }: Owner & { ids: Iterable<string>; pass?: number }) {
  if (pass > MAX_PASS) return
  const sorted = [...new Set(ids)].sort()
  const rows = pass ? sorted.slice(0, FOLLOW_UP_LIMIT) : sorted
  if (!rows.length) return
  const values = rows.map(id => Prisma.sql`(${userId},${id},${revision},${pass})`)
  await tx.$executeRaw`INSERT INTO ai_people_work (user_id,face_id,revision,pass) VALUES ${Prisma.join(values)}
    ON DUPLICATE KEY UPDATE ready_at=IF(VALUES(revision)>revision,CURRENT_TIMESTAMP(3),ready_at),
      revision=GREATEST(revision,VALUES(revision)), pass=LEAST(pass,VALUES(pass))`
}

export async function scheduleEdit(tx: Tx, options: Owner & { active: ReadonlySet<string>; ids: Iterable<string> }) {
  const ids = new Set<string>()
  for (const id of options.ids) {
    if (!options.active.has(id)) continue
    ids.add(id)
    if (ids.size > RECONCILE_PAGE) {
      // WHY: A large merge or undo must not generate an unbounded work insert inside the writer transaction.
      await tx.aiPeopleState.update({ where: { userId: options.userId }, data: { workKey: null } })
      return
    }
  }
  await enqueue(tx, { ...options, ids })
}

// WHY: Null cursor means the version sweep is complete. A retry or policy change starts at the first id.
export async function reconcile(tx: Tx, { state, key }: { state: AiPeopleState; key: string }) {
  const { userId, revision } = state
  if (state.workKey === key && state.cursor === null) return
  const after = state.workKey === key ? state.cursor : null
  const page = await tx.aiPeopleFace.findMany({ where: { userId, source: { available: true }, id: { gt: after ?? '' } },
    orderBy: { id: 'asc' }, select: { id: true }, take: RECONCILE_PAGE })
  await enqueue(tx, { userId, revision, ids: page.map(row => row.id) })
  await tx.aiPeopleState.update({ where: { userId }, data: { workKey: key,
    cursor: page.length === RECONCILE_PAGE ? page.at(-1)?.id : null } })
}

export type Target = { id: string; jobId: string; pass: number; revision: number }
export function targets(tx: Tx, userId: string) {
  return tx.$queryRaw<Target[]>`SELECT w.face_id AS id, w.pass, w.revision, a.job_id AS jobId
    FROM ai_people_work w JOIN ai_people_faces a ON a.user_id=w.user_id AND a.id=w.face_id
    JOIN ai_jobs j ON j.id=a.job_id AND j.user_id=w.user_id
    JOIN files f ON f.id=j.file_id AND f.user_id=w.user_id
    JOIN ai_vector_entries e ON e.job_id=j.id AND e.user_id=w.user_id AND e.collection=a.space
    WHERE w.user_id=${userId} AND w.ready_at <= CURRENT_TIMESTAMP(3) AND j.status='completed' AND f.status='active' AND f.deleted_at IS NULL
      AND ${eligibleMediaSql()} AND e.state='indexed' AND e.source_updated_at=j.updated_at
    ORDER BY w.ready_at,w.pass,w.face_id LIMIT ${MATCH_BATCH}`
}

export async function defer(tx: Tx, { userId, batch }: { userId: string; batch: Target[] }) {
  for (const { id, revision, pass } of batch) {
    const count = await tx.$executeRaw`UPDATE ai_people_work SET ready_at=TIMESTAMPADD(SECOND, ${GROUPING_RETRY_SECONDS}, CURRENT_TIMESTAMP(3))
      WHERE user_id=${userId} AND face_id=${id} AND revision=${revision} AND pass=${pass} AND ready_at <= CURRENT_TIMESTAMP(3)`
    if (count !== 1) throw new Error('People work was rescheduled')
  }
}

export async function claim(tx: Tx, { userId, target }: { userId: string; target: Target }): Promise<boolean> {
  const { id, revision, pass } = target
  // WHY: An earlier decision in this batch can enqueue a newer revision. Leave it for the next scan.
  const count = await tx.$executeRaw`DELETE FROM ai_people_work
    WHERE user_id=${userId} AND face_id=${id} AND revision=${revision} AND pass=${pass} AND ready_at <= CURRENT_TIMESTAMP(3)`
  return count === 1
}
