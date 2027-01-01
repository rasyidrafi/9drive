import { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { mediaSourceSelect } from '../media/version.js'
import {
  activeCompressionStatuses,
  type CompressionDelay,
  compressionDelay,
} from './compression.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import { isVideo } from './media-task-policy.js'
import { isModelAgnostic, tasks } from './tasks.js'

export const jobSelect = {
  file: { select: { mimeType: true } },
  id: true,
  fileId: true,
  status: true,
  attempt: true,
  modelId: true,
  modelRevision: true,
  profileId: true,
  executionModelId: true,
  executionModelRevision: true,
  taxonomyVersion: true,
  errorCode: true,
  updatedAt: true,
  createdAt: true,
  compressionDeadline: true,
  inputPreparation: { select: { status: true } },
  task: true,
} satisfies Prisma.AiJobSelect

export const newestJobFirst = [
  { updatedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.AiJobOrderByWithRelationInput[]

export type JobRow = Prisma.AiJobGetPayload<{ select: typeof jobSelect }>

type PublishedResult = {
  id: string; jobId: string; modelId: string; modelRevision: string; taxonomyVersion: number; completedAt: Date;
}

function attemptModel(job: JobRow) {
  const { status, task, modelId, modelRevision, executionModelId, executionModelRevision } = job
  if (status === 'queued' && isModelAgnostic(task)) return { modelId: '', modelRevision: '' }
  if (status !== 'queued' && typeof executionModelId === 'string' && executionModelId !== '' &&
      typeof executionModelRevision === 'string' && executionModelRevision !== '') {
    return { modelId: executionModelId, modelRevision: executionModelRevision }
  }
  return { modelId, modelRevision }
}

/* DESIGN: Attempt fields are independent of resultId and published metadata.
   A saved result can remain eligible while its replacement queues or fails. */
export function publicJob(job: JobRow, { delay = null, result }: { delay?: CompressionDelay | null; result?: PublishedResult } = {}) {
  const {
    file,
    executionModelId: _executionModelId,
    executionModelRevision: _executionModelRevision,
    createdAt: _createdAt,
    compressionDeadline: _deadline,
    inputPreparation,
    ...fields
  } = job
  const published = result ? {
    modelId: result.modelId, modelRevision: result.modelRevision, taxonomyVersion: result.taxonomyVersion,
    completedAt: result.completedAt,
  } : null
  const preparingInput = job.status === 'queued' && inputPreparation != null && inputPreparation.status !== 'ready'
  return { ...fields, ...attemptModel(job), ...(preparingInput ? { preparingInput } : {}), delay, isVideo: isVideo(file.mimeType), resultId: result?.id ?? null, published }
}

type JobSnapshot = { userId: string; jobs: JobRow[] }

export async function publishedResults(tx: Prisma.TransactionClient, { userId, jobs }: JobSnapshot) {
  if (!jobs.length) return new Map<string, PublishedResult>()
  const rows = await tx.$queryRaw<PublishedResult[]>(Prisma.sql`
    SELECT r.id, r.job_id AS jobId, r.model_id AS modelId, r.model_revision AS modelRevision,
      r.taxonomy_version AS taxonomyVersion, r.completed_at AS completedAt
    FROM ai_results r JOIN files f ON f.id = r.file_id AND f.user_id = r.user_id
    JOIN users u ON u.id = r.user_id AND u.role = 'admin' AND u.status = 'active'
    WHERE r.user_id = ${userId} AND r.job_id IN (${Prisma.join(jobs.map(job => job.id))})
      AND ${eligibleResultSql()}
  `)
  return new Map(rows.map(result => [result.jobId, result]))
}

export async function jobDelays(tx: Prisma.TransactionClient, { userId, jobs }: JobSnapshot) {
  const queued = jobs.filter((job) => job.status === 'queued')
  const result = new Map<string, CompressionDelay>()
  if (!queued.length) return result
  const compressions = await tx.compressionJob.findMany({
    where: {
      userId,
      fileId: { in: [...new Set(queued.map((job) => job.fileId))] },
      status: { in: [...activeCompressionStatuses] },
    },
    select: { fileId: true, userId: true, sourceVersion: true, status: true, createdAt: true },
  })
  if (!compressions.length) return result
  const files = await tx.file.findMany({
    where: { userId, id: { in: [...new Set(compressions.map((row) => row.fileId))] } },
    select: mediaSourceSelect,
  })
  const byId = new Map(files.map((file) => [file.id, file]))
  const [{ ts }] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  for (const job of queued) {
    const file = byId.get(job.fileId)
    const delay = file && compressionDelay({ file, compressions, job, now: ts })
    if (delay) result.set(job.id, delay)
  }
  return result
}

export function jobNotFound() {
  return new HttpError(HTTP.NOT_FOUND, 'AI_JOB_NOT_FOUND', 'Job not found.')
}

export function ownedJobs(userId: string) {
  return { userId, task: { in: tasks }, file: { userId },
    profile: { isNot: { retiredAt: { not: null } } } } satisfies Prisma.AiJobWhereInput
}
