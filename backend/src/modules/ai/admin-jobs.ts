import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { mediaSourceSelect } from '../media/version.js'
import {
  activeCompressionStatuses,
  type CompressionDelay,
  compressionDelay,
} from './compression.js'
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
  executionModelId: true,
  executionModelRevision: true,
  taxonomyVersion: true,
  errorCode: true,
  updatedAt: true,
  createdAt: true,
  compressionDeadline: true,
  task: true,
} satisfies Prisma.AiJobSelect

export const newestJobFirst = [
  { updatedAt: 'desc' },
  { id: 'desc' },
] satisfies Prisma.AiJobOrderByWithRelationInput[]

export type JobRow = Prisma.AiJobGetPayload<{ select: typeof jobSelect }>

export function publicJob(job: JobRow, delay: CompressionDelay | null = null) {
  const {
    file,
    executionModelId,
    executionModelRevision,
    createdAt: _createdAt,
    compressionDeadline: _deadline,
    ...fields
  } = job
  const rest = { ...fields, delay, isVideo: isVideo(file.mimeType) }
  if (job.status === 'queued')
    return isModelAgnostic(job.task) ? { ...rest, modelId: '', modelRevision: '' } : rest
  return typeof executionModelId === 'string' &&
    executionModelId !== '' &&
    typeof executionModelRevision === 'string' &&
    executionModelRevision !== ''
    ? { ...rest, modelId: executionModelId, modelRevision: executionModelRevision }
    : rest
}

type JobSnapshot = { userId: string; jobs: JobRow[] }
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
  return { userId, task: { in: tasks }, file: { userId } } satisfies Prisma.AiJobWhereInput
}
