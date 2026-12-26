import { Prisma } from '@prisma/client'
import type { ZodType } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { jobDelays, jobSelect, newestJobFirst, ownedJobs, publicJob } from './admin-jobs.js'
import { displayTracks } from './display-tracks.js'
import { parseFrameSamples } from './frame-samples.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { resultPayloads, tasks } from './tasks.js'

// WHY: Allowlist display fields so raw model output, especially biometric data, is never serialized.
function displayResult({ task, result: value, frameDigests }: { task: string; result: unknown; frameDigests: unknown }) {
  function project<Payload, Display>(
    schema: ZodType<Payload>,
    display: (result: Payload) => Display,
  ) {
    const parsed = schema.safeParse(value)
    return parsed.success ? display(parsed.data) : null
  }
  switch (task) {
    case 'image.classification':
      return project(resultPayloads['image.classification'], ({ labels }) => ({ labels }))
    case 'image.caption':
      return project(resultPayloads['image.caption'], ({ caption }) => ({ caption }))
    case 'image.ocr':
      return project(resultPayloads['image.ocr'], ({ text, lines }) => ({ text, lines }))
    case 'image.object_detection':
      return project(resultPayloads['image.object_detection'], ({ objects }) => {
        const detections = displayTracks(objects, parseFrameSamples(frameDigests))
        return detections && { detections }
      })
    case 'image.embedding':
      return project(resultPayloads['image.embedding'], ({ vector }) => ({
        dimensions: vector.length,
      }))
    case 'face.analysis':
      return project(resultPayloads['face.analysis'], ({ faces }) => {
        const detections = displayTracks(faces, parseFrameSamples(frameDigests))
        return detections && { detections }
      })
    default:
      return null
  }
}

async function ownedTaskFile(
  tx: Prisma.TransactionClient,
  { userId, fileId }: { userId: string; fileId: string },
) {
  const file = await tx.file.findFirst({
    where: { id: fileId, userId, status: 'active' },
    select: { id: true, mimeType: true },
  })
  if (!file || !mediaAllowsTask(file.mimeType, 'face.analysis'))
    throw new HttpError(HTTP.NOT_FOUND, 'FILE_NOT_FOUND', 'Media not found.')
  return file
}

type FileTaskOptions = { userId: string; fileId: string; includeResults?: boolean }

export function listFileTasks({ userId, fileId, includeResults = false }: FileTaskOptions) {
  return prisma.$transaction(
    async (tx) => {
      const file = await ownedTaskFile(tx, { userId, fileId })
      const where = {
        ...ownedJobs(userId),
        fileId: file.id,
        ...(isVideo(file.mimeType) ? { task: 'face.analysis', videoFaceConsent: true } : {}),
      }

      // WHY: Keep the status endpoint metadata-only; only the dedicated results view reads output.
      const rows = await tx.aiJob.findMany({
        where,
        select: jobSelect,
        orderBy: newestJobFirst,
      })
      const results = includeResults
        ? await tx.aiJob.findMany({
            where: { ...where, status: 'completed' },
            select: { id: true, task: true, result: true, frameDigests: true },
          })
        : []
      const delays = await jobDelays(tx, { userId, jobs: rows })
      const outputs = new Map(results.map((row) => [row.id, displayResult(row)]))
      const multiFrame = results.some(
        (row) => Array.isArray(row.frameDigests) && row.frameDigests.length > 1,
      )
      return {
        ...(includeResults && { multiFrame }),
        tasks: tasks
          .filter((task) => mediaAllowsTask(file.mimeType, task))
          .map((task) => {
            const jobs = rows
              .filter((job) => job.task === task)
              .map((job) =>
                includeResults
                  ? {
                      ...publicJob(job, delays.get(job.id) ?? null),
                      output: outputs.get(job.id) ?? null,
                    }
                  : publicJob(job, delays.get(job.id) ?? null),
              )
            return { task, status: jobs[0]?.status ?? 'not_started', jobs }
          }),
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}
