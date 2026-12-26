import { Prisma, type AiPeopleState } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleMediaSql } from './media-task-policy.js'
import { insertSources, writer, type Tx } from './people-repository.js'
import { findSpace } from './vector/points.js'
import { loadSources } from './vector-source.js'
import type { PeopleConfig } from './people/config.js'
import { observe } from './people/sync-observations.js'
import { decisionKey, enqueue, reconcile } from './people/work.js'

const INGEST_BATCH = 32

const available = Prisma.sql`(f.status='active' AND f.deleted_at IS NULL AND ${eligibleMediaSql()})`

export async function reconcileAvailability(state: AiPeopleState) {
  const { userId, revision } = state
  const changed = await prisma.$queryRaw<{ id: string }[]>`SELECT j.id FROM ai_people_sources s
    JOIN ai_jobs j ON j.id=s.job_id AND j.user_id=s.user_id
    JOIN files f ON f.id=j.file_id AND f.user_id=s.user_id
    WHERE s.user_id=${userId} AND s.available<>${available} LIMIT ${INGEST_BATCH}`
  if (!changed.length) return false
  await prisma.$transaction(async tx => {
    const owner = await writer(tx, { userId, revision })
    if (!owner.indexing || !owner.enabled) return
    const ids = Prisma.join(changed.map(row => row.id))
    await tx.$executeRaw`UPDATE ai_people_sources s JOIN ai_jobs j ON j.id=s.job_id AND j.user_id=s.user_id
      JOIN files f ON f.id=j.file_id AND f.user_id=s.user_id SET s.available=${available}
      WHERE s.user_id=${userId} AND s.job_id IN (${ids})`
    await tx.$executeRaw`DELETE w FROM ai_people_work w JOIN ai_people_faces a ON a.id=w.face_id
      JOIN ai_people_sources s ON s.job_id=a.job_id WHERE w.user_id=${userId} AND s.available=FALSE AND s.job_id IN (${ids})`
    await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 }, workKey: null } })
  })
  return true
}

function currentJobs(userId: string) {
  return Prisma.sql`FROM ai_jobs j JOIN files f ON f.id=j.file_id AND f.user_id=j.user_id
    LEFT JOIN ai_people_sources s ON s.user_id=j.user_id AND s.job_id=j.id
    LEFT JOIN ai_vector_entries e ON e.user_id=j.user_id AND e.job_id=j.id
    WHERE j.user_id=${userId} AND j.task='face.analysis' AND j.status='completed'
    AND f.status='active' AND f.deleted_at IS NULL AND ${eligibleMediaSql()}`
}

const missing = Prisma.sql`(s.job_id IS NULL OR s.version<>j.updated_at)`
const unready = Prisma.sql`(e.job_id IS NULL OR e.source_updated_at<>j.updated_at OR e.collection<>s.space OR e.state<>'indexed')`

export async function indexingStatus(tx: Tx, userId: string) {
  const [row] = await tx.$queryRaw<{ pending: bigint; failed: bigint }[]>`
    SELECT COUNT(*) AS pending, COUNT(IF(e.state='failed',1,NULL)) AS failed ${currentJobs(userId)} AND (${missing} OR ${unready})`
  return { pendingIndex: Number(row.pending), failed: Number(row.failed) }
}

export async function hasIncompleteIndex(tx: Tx, userId: string) {
  const rows = await tx.$queryRaw`SELECT j.id ${currentJobs(userId)} AND (${missing} OR ${unready}) LIMIT 1`
  return Array.isArray(rows) && rows.length > 0
}

async function ingestRows(config: PeopleConfig, userId: string) {
  const jobs = await prisma.$queryRaw<{ id: string }[]>`SELECT j.id ${currentJobs(userId)} AND ${missing}
    ORDER BY j.id LIMIT ${INGEST_BATCH}`
  const sources = await loadSources(userId, jobs.map(job => job.id))
  return sources.map(source => {
    const space = findSpace(config.spaces, source)
    if (!space) throw new Error('Unsupported People pipeline')
    return { userId, jobId: source.id, version: source.updatedAt, space: space.collection,
      faces: observe(space, source).map(({ face }) => face) }
  })
}

// WHY: Replaced results lose their decisions even when grouping is paused. Trash retains them for restore.
export async function cleanSources(userId: string) {
  const stale = await prisma.$queryRaw<{ id: string }[]>`SELECT j.id FROM ai_people_sources s JOIN ai_jobs j ON j.id=s.job_id
    WHERE s.user_id=${userId} AND (j.status<>'completed' OR j.updated_at<>s.version) LIMIT ${INGEST_BATCH}`
  if (!stale.length) return
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT revision FROM ai_people_states WHERE user_id=${userId} FOR UPDATE`
    const removed = await tx.$executeRaw`DELETE s FROM ai_people_sources s JOIN ai_jobs j ON j.id=s.job_id
      WHERE s.user_id=${userId} AND s.job_id IN (${Prisma.join(stale.map(row => row.id))})
      AND (j.status<>'completed' OR j.updated_at<>s.version)`
    if (removed) await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 }, workKey: null } })
  })
}

export async function prepare(config: PeopleConfig, state: AiPeopleState) {
  const { userId, revision } = state
  const rows = await ingestRows(config, userId)
  const key = decisionKey(config)
  if (!rows.length && key === state.workKey && state.cursor === null) return false
  await prisma.$transaction(async tx => {
    const current = await writer(tx, { userId, revision })
    if (!current.enabled || !current.indexing || !current.state) return
    await insertSources(tx, rows)
    await enqueue(tx, { userId, revision: revision + 1, ids: rows.flatMap(row => row.faces.map(face => face.id)) })
    await reconcile(tx, { state: current.state, key })
    if (rows.length) await tx.aiPeopleState.update({ where: { userId }, data: {
      revision: { increment: 1 }, lastSyncAt: new Date(), failed: false,
    } })
  })
  return rows.length > 0
}
