import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { parseFaceFrame, sameLinkedPeopleSource } from './people-crop-identity.js'
import { access, missing } from './people-repository.js'
import type { Face } from './people/types.js'
import { getProfile } from './profile-catalog.js'
import { historicalProfile } from './profiles.js'
import { resultSourceVersion } from './result-source.js'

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
  return sameLinkedPeopleSource(result.peopleSource, {
    userId, resultId: face.resultId, profileId: face.profileId, fileId: face.fileId, version: result.completedAt,
  })
}

function isCurrentResult(result: ThumbnailResult, scope: ThumbnailScope) {
  const { userId, face } = scope
  return result.id === face.resultId && result.userId === userId && result.fileId === face.fileId &&
    result.profileId === face.profileId && hasCurrentFile(result, scope) && hasCurrentPeopleSource(result, scope)
}

type ScopedFace = Pick<Face, 'resultId' | 'fileId' | 'slot'> & { profileId: string }
type ThumbnailScope = { userId: string; face: ScopedFace }

function thumbnailFrame(result: ThumbnailResult, { slot, frameIndex }: { slot: number; frameIndex?: number }) {
  // WHY: The saved box and digest must both belong to the same exact published frame manifest.
  if (result.profileId === null) throw missing()
  const profile = historicalProfile(result.profileId) ?? getProfile(result.profileId)
  if (!profile || profile.modelId !== result.modelId || profile.modelRevision !== result.modelRevision) throw missing()
  const frame = parseFaceFrame({ result: result.result, frameDigests: result.frameDigests, slot, frameIndex, profile })
  if (!frame) throw missing()
  return frame
}

type FaceRequest = {
  id: string
  userId: string
  frameIndex?: number
  ignored?: boolean
  allowIgnored?: boolean
}

function allowsFaceDisposition(
  face: { ignored: boolean },
  { ignored, allowIgnored = false }: Pick<FaceRequest, 'ignored' | 'allowIgnored'>,
) {
  return ignored === undefined ? !face.ignored || allowIgnored : face.ignored === ignored
}

function containsRequestedFrame(face: { frames: unknown }, frameIndex?: number) {
  return frameIndex === undefined || (Array.isArray(face.frames) && face.frames.includes(frameIndex))
}

async function loadCropFace(tx: Prisma.TransactionClient, {
  id, userId, frameIndex, ignored, allowIgnored = false,
}: FaceRequest) {
  const owner = await access(tx, userId)
  if (!owner.enabled || !owner.indexing) throw missing()
  const face = await tx.aiPeopleFace.findFirst({
    where: { userId, id }, select: { id: true, userId: true, resultId: true, fileId: true, slot: true, profileId: true, sampleIndex: true, frames: true, ignored: true },
  })
  if (!face || !allowsFaceDisposition(face, { ignored, allowIgnored }) || !containsRequestedFrame(face, frameIndex))
    throw missing()
  return face
}

function exactCrop(result: ThumbnailResult, { slot, sampleIndex, frameIndex }: {
  slot: number; sampleIndex: number; frameIndex?: number
}) {
  const representative = thumbnailFrame(result, { slot, frameIndex: sampleIndex })
  const transient = frameIndex !== undefined && frameIndex !== representative.frameIndex
  const { box, digest } = transient ? thumbnailFrame(result, { slot, frameIndex }) : representative
  return { box, digest, requestedFrameIndex: frameIndex, transient, split: sampleIndex >= 0 }
}

export async function loadThumbnailSourceTx(tx: Prisma.TransactionClient, request: FaceRequest) {
  const { userId, frameIndex } = request
  const face = await loadCropFace(tx, request)
  const [profile, result] = await Promise.all([
    tx.aiOwnerProfile.findUnique({
      where: { userId_profileId: { userId, profileId: face.profileId } },
      select: { disposition: true, scopeEpoch: true },
    }),
    thumbnailResult({ id: face.resultId, userId }, tx),
  ])
  if (!profile || profile.disposition === 'erasing') throw missing()
  if (!result || !isCurrentResult(result, { userId, face })) throw missing()
  return {
    resultId: face.resultId, profileId: face.profileId, fileId: face.fileId, scopeEpoch: profile.scopeEpoch, ignored: face.ignored,
    sourceVersion: result.sourceVersion, version: result.completedAt.getTime(), ...exactCrop(result, { ...face, frameIndex }),
  }
}

export function loadThumbnailSource({ id, userId, frameIndex, ignored, allowIgnored = false }: {
  id: string; userId: string; frameIndex?: number; ignored?: boolean; allowIgnored?: boolean
}) {
  const expectedIgnored = allowIgnored ? undefined : ignored ?? false
  return prisma.$transaction(tx => loadThumbnailSourceTx(tx, { id, userId, frameIndex, ignored: expectedIgnored, allowIgnored }))
}

export type ThumbnailSource = Omit<Awaited<ReturnType<typeof loadThumbnailSource>>, 'requestedFrameIndex' | 'transient' | 'split'> & { requestedFrameIndex?: number; transient?: boolean; split?: boolean }

function sameThumbnailScope(left: ThumbnailSource, right: ThumbnailSource): boolean {
  return left.resultId === right.resultId && left.profileId === right.profileId && left.fileId === right.fileId &&
    left.scopeEpoch === right.scopeEpoch && left.sourceVersion === right.sourceVersion && left.version === right.version
}

function sameThumbnailFrame(left: ThumbnailSource, right: ThumbnailSource): boolean {
  return left.digest === right.digest && left.box.every((value, index) => value === right.box.at(index))
}

export function sameThumbnailSource({ left, right, checkDisposition = true }: {
  left: ThumbnailSource
  right: ThumbnailSource
  checkDisposition?: boolean
}): boolean {
  return (!checkDisposition || left.ignored === right.ignored) &&
    sameThumbnailScope(left, right) && sameThumbnailFrame(left, right)
}
