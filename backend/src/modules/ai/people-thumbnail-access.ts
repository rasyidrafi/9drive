import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { parseFrameSamples } from './frame-samples.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import type { PeopleConfig } from './people/config.js'
import { access, missing } from './people-repository.js'
import type { Face } from './people/types.js'
import { getProfile } from './profile-catalog.js'
import { historicalProfile } from './profiles.js'
import { resultSourceVersion } from './result-source.js'
import { parseBox, type FaceBox } from './people-crop.js'

function thumbnailResult(where: { id: string; userId: string }, tx: Prisma.TransactionClient) {
  const { userId } = where
  return tx.aiResult.findFirst({
    where: {
      ...where,
      task: 'face.analysis',
      job: { file: { userId, status: 'active', deletedAt: null } },
    },
    select: {
      result: true,
      id: true,
      userId: true,
      completedAt: true,
      profileId: true,
      sourceVersion: true,
      fileId: true,
      modelId: true,
      modelRevision: true,
      peopleSource: true,
      frameDigests: true,
      videoFaceConsent: true,
      job: { select: { file: true } },
    },
  })
}

type ThumbnailResult = NonNullable<Awaited<ReturnType<typeof thumbnailResult>>>

function hasThumbnailConsent(result: ThumbnailResult, mimeType: string) {
  if (result.profileId === null) return false
  const profile = historicalProfile(result.profileId) ?? getProfile(result.profileId)
  return profile?.task === 'face.analysis' && profile.modelId === result.modelId &&
    profile.modelRevision === result.modelRevision && mediaAllowsTask(mimeType, 'face.analysis') &&
    (!isVideo(mimeType) || (profile.video && result.videoFaceConsent))
}

function hasCurrentFile(result: ThumbnailResult, { userId, face }: ThumbnailScope) {
  const file = result.job.file
  return file.id === face.fileId && file.userId === userId && file.status === 'active' &&
    file.deletedAt === null && result.sourceVersion === resultSourceVersion(file) &&
    hasThumbnailConsent(result, file.mimeType)
}

function hasCurrentPeopleSource(result: ThumbnailResult, { userId, face }: ThumbnailScope) {
  const source = result.peopleSource
  return source?.available === true && source.userId === userId && source.resultId === face.resultId &&
    source.profileId === face.profileId && source.fileId === face.fileId &&
    source.version.getTime() === result.completedAt.getTime()
}

function isCurrentResult(result: ThumbnailResult, scope: ThumbnailScope) {
  const { userId, face } = scope
  return result.id === face.resultId && result.userId === userId && result.fileId === face.fileId &&
    result.profileId === face.profileId && hasCurrentFile(result, scope) && hasCurrentPeopleSource(result, scope)
}

type ScopedFace = Pick<Face, 'resultId' | 'fileId' | 'slot'> & { profileId: string }
type ThumbnailScope = { userId: string; face: ScopedFace }

function thumbnailFrame(result: ThumbnailResult, slot: number) {
  const value = result.result as { faces?: { box: number[]; frameIndex: number }[] } | null
  const detection = Array.isArray(value?.faces) && slot >= 0 ? value.faces.at(slot) : undefined
  if (!detection || !Number.isSafeInteger(detection.frameIndex) || detection.frameIndex < 0) throw missing()
  const sample = parseFrameSamples(result.frameDigests).at(detection.frameIndex)
  if (!sample) throw missing()
  let box: FaceBox
  try { box = parseBox(detection.box) } catch { throw missing() }
  return { box, digest: sample.digest }
}

export function loadThumbnailSource({ id, userId }: { id: string; userId: string }) {
  return prisma.$transaction(async (tx) => {
    const owner = await access(tx, userId)
    if (!owner.enabled || !owner.indexing) throw missing()
    const face = await tx.aiPeopleFace.findFirst({
      where: { userId, id }, select: { id: true, userId: true, resultId: true, fileId: true, slot: true, profileId: true },
    })
    if (!face || face.id !== id || face.userId !== userId) throw missing()
    const profile = await tx.aiOwnerProfile.findUnique({
      where: { userId_profileId: { userId, profileId: face.profileId } },
      select: { disposition: true, scopeEpoch: true },
    })
    if (!profile || profile.disposition === 'erasing') throw missing()
    const result = await thumbnailResult({ id: face.resultId, userId }, tx)
    if (!result || !isCurrentResult(result, { userId, face })) throw missing()
    return {
      resultId: face.resultId, profileId: face.profileId, fileId: face.fileId, scopeEpoch: profile.scopeEpoch,
      sourceVersion: result.sourceVersion, version: result.completedAt.getTime(), ...thumbnailFrame(result, face.slot),
    }
  })
}

export function authorizedThumbnailSource(_config: PeopleConfig, lookup: { id: string; userId: string }) {
  return loadThumbnailSource(lookup)
}

export type ThumbnailSource = Awaited<ReturnType<typeof loadThumbnailSource>>

export function sameThumbnailSource(left: ThumbnailSource, right: ThumbnailSource): boolean {
  return left.resultId === right.resultId && left.profileId === right.profileId && left.fileId === right.fileId &&
    left.scopeEpoch === right.scopeEpoch && left.sourceVersion === right.sourceVersion && left.version === right.version &&
    left.digest === right.digest && left.box.every((value, index) => value === right.box.at(index))
}
