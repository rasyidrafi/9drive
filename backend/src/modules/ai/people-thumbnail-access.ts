import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { parseFrameSamples } from './frame-samples.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import type { PeopleConfig } from './people/config.js'
import { access, missing } from './people-repository.js'
import type { Face } from './people/types.js'

function thumbnailJob(where: { id: string; userId: string }, tx: Prisma.TransactionClient) {
  const { userId } = where
  return tx.aiJob.findFirst({
    where: {
      ...where,
      task: 'face.analysis',
      status: 'completed',
      file: { userId, status: 'active', deletedAt: null },
    },
    select: {
      result: true,
      updatedAt: true,
      fileId: true,
      modelId: true,
      modelRevision: true,
      peopleSource: true,
      frameDigests: true,
      videoFaceConsent: true,
      file: { select: { mimeType: true } },
    },
  })
}

type ThumbnailJob = NonNullable<Awaited<ReturnType<typeof thumbnailJob>>>

function hasThumbnailConsent(job: ThumbnailJob) {
  const { mimeType } = job.file
  return mediaAllowsTask(mimeType, 'face.analysis') && (!isVideo(mimeType) || job.videoFaceConsent)
}

function currentSource(
  job: ThumbnailJob,
  { userId, spaces }: { userId: string; spaces: PeopleConfig['spaces'] },
) {
  const source = job.peopleSource
  if (
    !source ||
    source.userId !== userId ||
    source.version.getTime() !== job.updatedAt.getTime() ||
    !spaces.some(
      (space) =>
        space.collection === source.space &&
        space.modelId === job.modelId &&
        space.modelRevision === job.modelRevision,
    )
  )
    throw missing()
  return source
}

function thumbnailFrame(job: ThumbnailJob, face: Face) {
  const result = job.result as { faces: { box: number[]; frameIndex: number }[] } | null
  const detection = result?.faces[face.slot]
  if (!detection) throw missing()
  const sample = parseFrameSamples(job.frameDigests).at(detection.frameIndex)
  if (!sample) throw missing()
  return { fileId: face.fileId, box: detection.box, digest: sample.digest, version: job.updatedAt.getTime() }
}

export function authorizedThumbnailSource(
  config: PeopleConfig,
  { id, userId }: { id: string; userId: string },
) {
  return prisma.$transaction(async (tx) => {
    const owner = await access(tx, userId)
    if (!owner.enabled || !owner.indexing) throw missing()
    // WHY: The UUID prefix avoids scanning the owner's book twice per thumbnail. It is a lookup hint, never an access grant.
    const jobIdHint = id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, '$1-$2-$3-$4-$5')
    const job = await thumbnailJob({ id: jobIdHint, userId }, tx)
    if (!job || !hasThumbnailConsent(job)) throw missing()
    const source = currentSource(job, { userId, spaces: config.spaces })
    const face = (source.faces as Face[]).find(
      (candidate) =>
        candidate.id === id && candidate.fileId === job.fileId && candidate.jobId === jobIdHint,
    )
    if (!face) throw missing()
    return thumbnailFrame(job, face)
  })
}
