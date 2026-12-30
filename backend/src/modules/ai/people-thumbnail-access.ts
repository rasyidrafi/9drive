import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { parseFaceFrame, sameLinkedPeopleSource } from './people-crop-identity.js'
import { access, missing } from './people-repository.js'
import type { Face } from './people/types.js'
import { getProfile } from './profile-catalog.js'
import { historicalProfile } from './profiles.js'
import { resultSourceSelect, resultSourceVersion } from './result-source.js'

const resultSelect = {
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
  job: { select: { file: { select: { ...resultSourceSelect, status: true, deletedAt: true } } } },
} as const

async function thumbnailResults(tx: Prisma.TransactionClient, { userId, ids }: { userId: string; ids: string[] }) {
  return await tx.aiResult.findMany({
    where: { userId, id: { in: ids }, task: 'face.analysis', job: { file: { userId, status: 'active', deletedAt: null } } },
    select: resultSelect,
  })
}

type ThumbnailResult = Awaited<ReturnType<typeof thumbnailResults>>[number]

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
  return frameIndex === undefined || (Number.isSafeInteger(frameIndex) && frameIndex >= 0 &&
    Array.isArray(face.frames) && face.frames.includes(frameIndex))
}

function exactCrop(result: ThumbnailResult, { slot, sampleIndex, frameIndex }: {
  slot: number; sampleIndex: number; frameIndex?: number
}) {
  const representative = thumbnailFrame(result, { slot, frameIndex: sampleIndex })
  const transient = frameIndex !== undefined && frameIndex !== representative.frameIndex
  const { box, digest } = transient ? thumbnailFrame(result, { slot, frameIndex }) : representative
  return { box, digest, requestedFrameIndex: frameIndex, transient, split: sampleIndex >= 0 }
}

function allowsRequestedFace(face: { ignored: boolean; frames: unknown }, request: FaceRequest) {
  return allowsFaceDisposition(face, request) && containsRequestedFrame(face, request.frameIndex)
}

async function loadSources(tx: Prisma.TransactionClient, requests: FaceRequest[]) {
  const first = requests.at(0)
  if (!first) return []
  const userId = first.userId
  const owner = await access(tx, userId)
  if (!owner.enabled || !owner.indexing) return requests.map(() => undefined)
  const faces = await tx.aiPeopleFace.findMany({
    where: { userId, id: { in: requests.map(request => request.id) } },
    select: { id: true, userId: true, resultId: true, fileId: true, slot: true, profileId: true, sampleIndex: true, frames: true, ignored: true },
  })
  const [profiles, results] = await Promise.all([
    tx.aiOwnerProfile.findMany({ where: { userId, profileId: { in: faces.map(face => face.profileId) } }, select: { profileId: true, disposition: true, scopeEpoch: true } }),
    thumbnailResults(tx, { userId, ids: faces.map(face => face.resultId) }),
  ])
  return requests.map(request => {
    const face = faces.find(row => row.id === request.id && row.userId === userId && row.userId === request.userId)
    if (!face || !allowsRequestedFace(face, request)) return undefined
    const profile = profiles.find(row => row.profileId === face.profileId)
    const result = results.find(row => row.id === face.resultId && row.userId === userId)
    if (!profile || profile.disposition === 'erasing' || !result || !isCurrentResult(result, { userId, face })) return undefined
    try {
      return { resultId: face.resultId, profileId: face.profileId, fileId: face.fileId, scopeEpoch: profile.scopeEpoch, ignored: face.ignored,
        sourceVersion: result.sourceVersion, version: result.completedAt.getTime(), ...exactCrop(result, { ...face, frameIndex: request.frameIndex }) }
    } catch (error) {
      if (error instanceof HttpError && error.status === HTTP.NOT_FOUND) return undefined
      throw error
    }
  })
}

export async function loadThumbnailSourceTx(tx: Prisma.TransactionClient, request: FaceRequest) {
  const [source] = await loadSources(tx, [request])
  if (!source) throw missing()
  return source
}

export async function loadThumbnailSourcesTx(tx: Prisma.TransactionClient, requests: Omit<FaceRequest, 'allowIgnored'>[]) {
  return await loadSources(tx, requests.map(({ id, userId, frameIndex, ignored }) => ({ id, userId, frameIndex, ignored })))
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
