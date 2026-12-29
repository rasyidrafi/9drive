import { Prisma } from '@prisma/client'
import type { ZodType } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { jobDelays, jobSelect, newestJobFirst, ownedJobs, publicJob, publishedResults } from './admin-jobs.js'
import { displayFaceTracks, displayTracks, type FaceDisplay, type FaceDisplayBySlot } from './display-tracks.js'
import { parseFrameSamples } from './frame-samples.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { resultPayloads, tasks } from './tasks.js'
import { clusterIdentity, fromObservations, observationClusterOn, observationScope } from './people/read-scope.js'

// WHY: Allowlist display fields so raw model output, especially biometric data, is never serialized.
function displayResult({ task, result: value, frameDigests, people }: {
  task: string; result: unknown; frameDigests: unknown; people?: FaceDisplayBySlot
}) {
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
        const detections = displayFaceTracks(faces, { samples: parseFrameSamples(frameDigests), people })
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
    where: { id: fileId, userId, status: 'active', deletedAt: null },
    select: { id: true, mimeType: true },
  })
  if (!file || !mediaAllowsTask(file.mimeType, 'face.analysis'))
    throw new HttpError(HTTP.NOT_FOUND, 'FILE_NOT_FOUND', 'Media not found.')
  return file
}

type FaceDisplayRow = Omit<FaceDisplay, 'ignored'> & { resultId: string; slot: number; frames: unknown; ignored: boolean | number }

async function publishedFacePeople(tx: Prisma.TransactionClient, { userId, fileId, ids }: { userId: string; fileId: string; ids: string[] }) {
  const byResult = new Map<string, Map<number, Map<number, FaceDisplay>>>()
  if (ids.length === 0) return byResult
  const rows = await tx.$queryRaw<FaceDisplayRow[]>(Prisma.sql`
    SELECT a.result_id AS resultId, a.slot, a.id, a.frames, a.ignored, a.profile_id AS profileId, ps.revision,
      c.id AS personId, NULLIF(TRIM(i.name), '') AS name
    ${fromObservations}
    JOIN ai_people_states ps ON ps.user_id=a.user_id AND ps.enabled=TRUE
    JOIN ai_vector_policies vp ON vp.user_id=a.user_id AND vp.face=TRUE
    LEFT JOIN ai_clusters c ON ${observationClusterOn}
    ${clusterIdentity}
    WHERE ${observationScope({ userId })} AND a.file_id=${fileId} AND a.result_id IN (${Prisma.join(ids)})
      AND s.available=TRUE AND COALESCE(i.hidden,FALSE)=FALSE`)
  return indexFacePeople(rows, byResult)
}

function indexFacePeople(rows: FaceDisplayRow[], byResult: Map<string, Map<number, Map<number, FaceDisplay>>>) {
  for (const row of rows) {
    const { resultId, slot, frames, ignored, id, name, personId, profileId, revision } = row
    if (!Array.isArray(frames)) continue
    const slots = byResult.get(resultId) ?? new Map<number, Map<number, FaceDisplay>>()
    const list = slots.get(slot) ?? new Map<number, FaceDisplay>()
    const assignment = Boolean(ignored) ? { personId: null, name: null } : { personId, name }
    for (const index of frames) if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
      list.set(index, { id, ...assignment, profileId, revision, ignored: Boolean(ignored) })
    }
    slots.set(slot, list)
    byResult.set(resultId, slots)
  }
  return byResult
}

type FileTaskOptions = { userId: string; fileId: string; includeResults?: boolean }

/* DESIGN: Both file endpoints return { tasks: [{ task, jobs }] }. Only /results adds
   output and multiFrame to each job; there is no task-wide attempt or frame state. */
export function listFileTasks({ userId, fileId, includeResults = false }: FileTaskOptions) {
  return prisma.$transaction(
    async (tx) => {
      const file = await ownedTaskFile(tx, { userId, fileId })
      const where = {
        ...ownedJobs(userId),
        fileId: file.id,
      }

      // WHY: Keep the status endpoint metadata-only; only the dedicated results view reads output.
      const rows = await tx.aiJob.findMany({
        where,
        select: { ...jobSelect, videoFaceConsent: true },
        orderBy: newestJobFirst,
      })
      const published = await publishedResults(tx, { userId, jobs: rows })
      const results = includeResults && published.size
        ? await tx.aiResult.findMany({
          where: { userId, fileId, id: { in: [...published.values()].map(({ id }) => id) } },
          select: { id: true, task: true, result: true, frameDigests: true },
        })
        : []
      const people = await publishedFacePeople(tx, {
        userId, fileId, ids: results.filter(row => row.task === 'face.analysis').map(row => row.id),
      })
      const delays = await jobDelays(tx, { userId, jobs: rows })
      const outputs = new Map(results.map((row) => [row.id, {
        output: displayResult({ ...row, people: people.get(row.id) }), multiFrame: parseFrameSamples(row.frameDigests).length > 1,
      }]))
      const video = isVideo(file.mimeType)
      return {
        tasks: tasks
          .filter((task) => mediaAllowsTask(file.mimeType, task))
          .map((task) => {
            const jobs = rows
              .filter((job) => job.task === task && (!video || job.videoFaceConsent || published.has(job.id)))
              .map(({ videoFaceConsent: _videoFaceConsent, ...job }) => {
                const result = published.get(job.id)
                const visible = publicJob(job, { delay: delays.get(job.id), result })
                const output = result && outputs.get(result.id)
                return includeResults ? { ...visible, ...(output ?? { output: null, multiFrame: false }) } : visible
              })
            return { task, jobs }
          }),
      }
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
}
