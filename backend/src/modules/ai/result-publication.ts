import { restoreMatchingCrops, snapshotCrops } from './people-crop-transfer.js'
import { randomUUID } from 'node:crypto'
import { type AiJob, type AiResult, Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { invalidLease } from './job-claim.js'
import type { Completion } from './tasks.js'

type Tx = Prisma.TransactionClient

export function replacementConflict() {
  return new HttpError(HTTP.CONFLICT, 'AI_REPLACEMENT_STALE', 'The result or People decisions changed. Review the replacement again.')
}

export async function lockPeopleRevision(tx: Tx, userId: string) {
  const states = await tx.$queryRaw<{ revision: number }[]>`
    SELECT revision FROM ai_people_states WHERE user_id = ${userId} FOR UPDATE`
  return states.at(0)?.revision ?? 0
}

function referencesRemovedId(value: Prisma.JsonValue, ids: ReadonlySet<string>): boolean {
  if (typeof value === 'string') return ids.has(value)
  if (value === null || typeof value !== 'object') return false
  return Object.entries(value).some(([key, child]) => ids.has(key) || (child !== undefined && referencesRemovedId(child, ids)))
}

// DESIGN: The job and (for Face) the owner's revision row are locked by the caller.
export async function removePublishedResult(tx: Tx, result: Pick<AiResult, 'id' | 'userId' | 'profileId' | 'task'>) {
  const { id, userId, profileId, task } = result
  await tx.aiVectorEntry.updateMany({ where: { resultId: id, userId }, data: { state: 'cleanup' } })
  if (task === 'face.analysis' && profileId !== null) await invalidatePeopleSource(tx, { id, userId, profileId })
  await tx.aiResult.deleteMany({ where: { id, userId } })
}

async function invalidatePeopleSource(tx: Tx, { id, userId, profileId }: { id: string; userId: string; profileId: string }) {
  const faces = await tx.aiPeopleFace.findMany({ where: { userId, profileId, resultId: id }, select: { id: true, clusterId: true } })
  const faceIds = faces.map(face => face.id)
  const clusters = [...new Set(faces.flatMap(face => face.clusterId === null ? [] : [face.clusterId]))]
  const refs = new Set([id, ...faceIds])
  const history = await tx.aiPeopleOperation.findMany({ where: { userId }, select: { id: true, entry: true } })
  const obsolete = history.filter(row => referencesRemovedId(row.entry, refs)).map(row => row.id)
  if (obsolete.length) await tx.aiPeopleOperation.deleteMany({ where: { userId, id: { in: obsolete } } })
  if (faceIds.length) await tx.peopleIdentity.updateMany({ where: { userId, coverId: { in: faceIds } }, data: { coverId: null } })
  if (clusters.length) await tx.aiPeopleQuestion.deleteMany({ where: { userId, profileId, OR: [
    { firstId: { in: clusters } }, { secondId: { in: clusters } },
  ] } })
  await tx.aiPeopleState.updateMany({ where: { userId }, data: { revision: { increment: 1 } } })
}

async function samePublication(tx: Tx, { id, job, result }: { id: string; job: AiJob; result: Completion }) {
  const frames = job.frameDigests === null ? null : JSON.stringify(job.frameDigests)
  const matches = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM ai_results WHERE id = ${id} AND job_id = ${job.id}
      AND result = CAST(${result.json} AS JSON) AND frame_digests <=> CAST(${frames} AS JSON)
      AND source_version = ${job.sourceVersion} AND model_id = ${job.executionModelId}
      AND model_revision = ${job.executionModelRevision} AND taxonomy_version = ${job.taxonomyVersion}
      AND video_face_consent = ${job.videoFaceConsent}`
  return matches.length > 0
}

export async function replayPublication(tx: Tx, { job, result }: { job: AiJob; result: Completion }) {
  const matches = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM ai_results WHERE job_id = ${job.id} AND user_id = ${job.userId}
      AND task = ${result.task} AND result = CAST(${result.json} AS JSON)`
  if (matches.length === 0) throw invalidLease()
}

export async function publishResult(tx: Tx, { job, result, now }: { job: AiJob; result: Completion; now: Date }) {
  const previous = await tx.aiResult.findUnique({ where: { jobId: job.id }, select: { id: true } })
  if (!await baseMatches(tx, { job, previousId: previous?.id ?? null })) return false
  if (!previous || !await samePublication(tx, { id: previous.id, job, result })) {
    const crops = previous ? await snapshotCrops(tx, { job, resultId: previous.id }) : []
    if (previous) await removePublishedResult(tx, { id: previous.id, task: job.task, userId: job.userId, profileId: job.profileId })
    const resultId = await insertPublication(tx, { job, result, now })
    if (crops.length) await restoreMatchingCrops(tx, { job, resultId, crops })
  }
  await tx.aiJob.update({ where: { id: job.id }, data: {
    status: 'completed', completedAt: now, leaseExpiresAt: null, errorCode: null, frameDigests: Prisma.DbNull,
    baseResultId: null, baseRevision: null,
  } })
  return true
}

async function baseMatches(tx: Tx, { job, previousId }: { job: AiJob; previousId: string | null }) {
  const face = job.task === 'face.analysis'
  const revision = face ? await lockPeopleRevision(tx, job.userId) : null
  if (previousId !== job.baseResultId) return false
  return !face || previousId === null || revision === job.baseRevision
}

async function insertPublication(tx: Tx, { job, result, now }: { job: AiJob; result: Completion; now: Date }) {
  const { sourceVersion, executionModelId, executionModelRevision } = job
  if (sourceVersion === null || sourceVersion === '' || executionModelId === null || executionModelId === '' ||
    executionModelRevision === null || executionModelRevision === '') throw invalidLease()
  // WHY: Bind JSON as text; Prisma's JS JSON bridge can round floats and break replay.
  const frames = job.frameDigests === null ? null : JSON.stringify(job.frameDigests)
  const id = randomUUID()
  await tx.$executeRaw`
    INSERT INTO ai_results (id, job_id, user_id, file_id, task, profile_id, model_id, model_revision,
      taxonomy_version, source_version, frame_digests, result, completed_at, video_face_consent)
    VALUES (${id}, ${job.id}, ${job.userId}, ${job.fileId}, ${job.task}, ${job.profileId},
      ${job.executionModelId}, ${job.executionModelRevision}, ${job.taxonomyVersion}, ${job.sourceVersion},
      CAST(${frames} AS JSON), CAST(${result.json} AS JSON), ${now}, ${job.videoFaceConsent})`
  return id
}
