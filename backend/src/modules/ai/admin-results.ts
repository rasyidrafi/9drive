import { Prisma } from '@prisma/client'
import type { ZodType } from 'zod'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { jobDelays, jobSelect, newestJobFirst, ownedJobs, publicJob, publishedResults } from './admin-jobs.js'
import { displayFaceTracks, displayTracks, type FaceDisplay, type FaceDisplayBySlot } from './display-tracks.js'
import { parseFrameSamplesForProfile } from './frame-samples.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { getProfile, historicalProfile } from './profiles.js'
import { resultPayloads, resultSchema, tasks, validFrameReferences, validateProfileResult, type Task } from './tasks.js'
import { clusterIdentity, fromObservations, observationClusterOn, observationScope } from './people/read-scope.js'

const FACE_ANALYSIS_TASK = 'face.analysis' as const

function validSpatialResult({ frameTask, payload, frameDigests, profile }: {
  frameTask: Task; payload: unknown; frameDigests: unknown; profile: ReturnType<typeof getProfile>
}) {
  const completion = resultSchema.safeParse(payload)
  if (!completion.success || completion.data.task !== frameTask) return false
  if (frameTask === FACE_ANALYSIS_TASK) {
    if (!profile || profile.task !== FACE_ANALYSIS_TASK) return false
    try { validateProfileResult(profile, completion.data) } catch { return false }
  }
  return validFrameReferences(completion.data, { frameDigests, profile })
}

function projectResult<Payload, Display>({ schema, value, display, frameTask, frameDigests, profile }: {
  schema: ZodType<Payload>; value: unknown; display: (result: Payload) => Display; frameTask?: Task
  frameDigests: unknown; profile: ReturnType<typeof getProfile>
}) {
  const parsed = schema.safeParse(value)
  return parsed.success && (frameTask === undefined || validSpatialResult({ frameTask, payload: parsed.data, frameDigests, profile }))
    ? display(parsed.data)
    : null
}

function resultProfile(profileId: string | null) {
  return profileId === null ? undefined : historicalProfile(profileId) ?? getProfile(profileId)
}

// WHY: Allowlist display fields so raw model output, especially biometric data, is never serialized.
function displayResult({ task, result: value, frameDigests, profileId, people }: {
  task: string; result: unknown; frameDigests: unknown; profileId: string | null; people?: FaceDisplayBySlot
}) {
  const profile = resultProfile(profileId)
  const samples = profileId !== null && profile === undefined ? [] : parseFrameSamplesForProfile(frameDigests, profile)
  const project = <Payload, Display>({ schema, display, frameTask }: {
    schema: ZodType<Payload>; display: (result: Payload) => Display; frameTask?: Task
  }) => projectResult({ schema, value, display, frameTask, frameDigests, profile })
  switch (task) {
    case 'image.classification':
      return project({ schema: resultPayloads['image.classification'], display: ({ labels }) => ({ labels }) })
    case 'image.caption':
      return project({ schema: resultPayloads['image.caption'], display: ({ caption }) => ({ caption }) })
    case 'image.ocr':
      return project({ schema: resultPayloads['image.ocr'], display: ({ text, lines }) => ({ text, lines }), frameTask: 'image.ocr' })
    case 'image.object_detection':
      return project({ schema: resultPayloads['image.object_detection'], display: ({ objects }) => {
        const detections = displayTracks(objects, samples)
        return detections && { detections }
      }, frameTask: 'image.object_detection' })
    case 'image.embedding':
      return project({ schema: resultPayloads['image.embedding'], display: ({ vector }) => ({
        dimensions: vector.length,
      }) })
    case FACE_ANALYSIS_TASK:
      return project({ schema: resultPayloads['face.analysis'], display: ({ faces }) => {
        const detections = displayFaceTracks(faces, { samples, people })
        return detections && { detections }
      }, frameTask: FACE_ANALYSIS_TASK })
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
  if (!file || !mediaAllowsTask(file.mimeType, FACE_ANALYSIS_TASK))
    throw new HttpError(HTTP.NOT_FOUND, 'FILE_NOT_FOUND', 'Media not found.')
  return file
}

type FaceDisplayRow = Omit<FaceDisplay, 'ignored' | 'representativeFrameIndex'> & {
  resultId: string; slot: number; frames: unknown; ignored: boolean | number; representativeFrameIndex: number | string | null
}

async function publishedFacePeople(tx: Prisma.TransactionClient, { userId, fileId, ids }: { userId: string; fileId: string; ids: string[] }) {
  const byResult = new Map<string, Map<number, Map<number, FaceDisplay>>>()
  if (ids.length === 0) return byResult
  const rows = await tx.$queryRaw<FaceDisplayRow[]>(Prisma.sql`
    SELECT a.result_id AS resultId, a.slot, a.id, a.frames, a.ignored, a.profile_id AS profileId, ps.revision,
      c.id AS personId, NULLIF(TRIM(i.name), '') AS name,
      CASE WHEN a.sample_index>=0 THEN CAST(a.sample_index AS CHAR)
        WHEN JSON_TYPE(JSON_EXTRACT(r.result, CONCAT('$.faces[', a.slot, '].frameIndex'))) = 'INTEGER'
        THEN JSON_UNQUOTE(JSON_EXTRACT(r.result, CONCAT('$.faces[', a.slot, '].frameIndex'))) END AS representativeFrameIndex
    ${fromObservations}
    JOIN ai_people_states ps ON ps.user_id=a.user_id AND ps.enabled=TRUE
    JOIN ai_vector_policies vp ON vp.user_id=a.user_id AND vp.face=TRUE
    LEFT JOIN ai_clusters c ON ${observationClusterOn}
    ${clusterIdentity}
    WHERE ${observationScope({ userId })} AND a.file_id=${fileId} AND a.result_id IN (${Prisma.join(ids)})
      AND s.available=TRUE AND COALESCE(i.hidden,FALSE)=FALSE`)
  return indexFacePeople(rows, byResult)
}

function parseRepresentativeFrameIndex(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return undefined
  const index = Number(value)
  return Number.isSafeInteger(index) && index >= 0 ? index : undefined
}

function indexFacePeople(rows: FaceDisplayRow[], byResult: Map<string, Map<number, Map<number, FaceDisplay>>>) {
  for (const row of rows) {
    const { resultId, slot, frames, ignored, id, name, personId, profileId, revision } = row
    if (!Array.isArray(frames)) continue
    const representativeFrameIndex = parseRepresentativeFrameIndex(row.representativeFrameIndex)
    const slots = byResult.get(resultId) ?? new Map<number, Map<number, FaceDisplay>>()
    const list = slots.get(slot) ?? new Map<number, FaceDisplay>()
    const assignment = Boolean(ignored) ? { personId: null, name: null } : { personId, name }
    for (const index of frames) if (typeof index === 'number' && Number.isSafeInteger(index) && index >= 0) {
      list.set(index, { id, ...assignment, profileId, revision, ignored: Boolean(ignored), representativeFrameIndex })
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
          select: { id: true, task: true, result: true, frameDigests: true, profileId: true },
        })
        : []
      const people = await publishedFacePeople(tx, {
        userId, fileId, ids: results.filter(row => row.task === FACE_ANALYSIS_TASK).map(row => row.id),
      })
      const delays = await jobDelays(tx, { userId, jobs: rows })
      const outputs = new Map(results.map((row) => {
        const profile = row.profileId === null ? undefined : historicalProfile(row.profileId) ?? getProfile(row.profileId)
        const samples = row.profileId !== null && profile === undefined ? [] : parseFrameSamplesForProfile(row.frameDigests, profile)
        return [row.id, {
          output: displayResult({ ...row, people: people.get(row.id) }),
          multiFrame: samples.length > 1,
        }] as const
      }))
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
