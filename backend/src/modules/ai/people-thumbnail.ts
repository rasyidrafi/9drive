import { captureProviderProof } from './preview-proof.js'
import { canonicalSourceVersion, getCanonicalPreview } from './canonical-preview.js'
import type { ConnectedAccount, File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { assertLegacyPreviewAllowed, requiresRecoveryPresentation } from '../recovery/restrictions.js'
import type { SelectedFrame } from './frame-selection.js'
import { frameDigest, inputRendition } from './input-rendition.js'
import { isVideo, mediaAllowsTask } from './media-task-policy.js'
import { parseBox as parseCropBox, type FaceBox } from './people-crop.js'
import { externalThumbnail } from './people-remote.js'
import { getProfile } from './profile-catalog.js'
import { historicalProfile } from './profiles.js'
import { resultSourceVersion } from './result-source.js'
import { createVisualFrames } from './still-preview.js'
import type { RemoteStage } from './still-preview-remote.js'
import { heicMimeTypes, sharpMimeTypes } from './still-preview-render.js'
import { hasVerifiedPeopleSource, stageVerifiedPeopleSource } from './verified-people-source.js'

export type OwnedFile = File & { connectedAccount: ConnectedAccount }

const PREVIEW_TIMEOUT_MS = 100_000
const FACE_ANALYSIS_TASK = 'face.analysis'
export type { FaceBox }

function notFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function invalidBox() {
  return new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid face region.')
}

export function parseBox(box: readonly number[]): FaceBox {
  try {
    return parseCropBox(box)
  } catch {
    throw invalidBox()
  }
}

export type FileKey = { userId: string; fileId: string }

function hasConnectedAccount(
  account: ConnectedAccount | null | undefined,
  { accountId, userId }: { accountId: string; userId: string },
): boolean {
  return (
    account != null &&
    account.id === accountId &&
    account.userId === userId &&
    account.status === 'connected'
  )
}

function isOwnedActiveFile(file: OwnedFile | null, { userId, fileId }: FileKey): file is OwnedFile {
  // WHY: MySQL collations may compare loosely, so enforce strict equality on the fresh row.
  return (
    file != null &&
    file.id === fileId &&
    file.userId === userId &&
    file.status === 'active' &&
    file.deletedAt == null
  )
}

async function findOwnedActiveFile(db: Pick<Prisma.TransactionClient, 'file'>, { userId, fileId }: FileKey): Promise<OwnedFile> {
  if (typeof userId !== 'string' || typeof fileId !== 'string' || !userId || !fileId)
    throw notFound()
  const file = await db.file.findFirst({
    where: { id: fileId, userId, status: 'active' },
    include: { connectedAccount: true },
  })
  if (!isOwnedActiveFile(file, { userId, fileId })) throw notFound()
  if (!hasConnectedAccount(file.connectedAccount, { accountId: file.connectedAccountId, userId }))
    throw notFound()
  return file
}

export async function loadOwnedActiveFile(input: FileKey): Promise<OwnedFile> {
  const file = await findOwnedActiveFile(prisma, input)
  await assertLegacyPreviewAllowed(file)
  return file
}

export async function loadOwnedActiveFileTx(tx: Prisma.TransactionClient, input: FileKey): Promise<OwnedFile> {
  const file = await findOwnedActiveFile(tx, input)
  if (await requiresRecoveryPresentation(file, tx)) {
    throw new HttpError(HTTP.NOT_FOUND, 'PREVIEW_UNAVAILABLE', 'This preview is not available.')
  }
  return file
}

export function sameFileContent(original: OwnedFile, current: OwnedFile): boolean {
  return resultSourceVersion(original) === resultSourceVersion(current)
}

export function sourceFrameTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(PREVIEW_TIMEOUT_MS)
  return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
}

type PeopleSourceFrameOptions = {
  signal: AbortSignal
  profileId?: string
  authorize?: () => Promise<boolean>
  stage?: RemoteStage
}

function faceProfile(profileId?: string) {
  const profile = profileId === undefined ? undefined : historicalProfile(profileId) ?? getProfile(profileId)
  if (profileId !== undefined && profile?.task !== FACE_ANALYSIS_TASK) throw notFound()
  return profile
}

function createPeopleSourceFrames(
  file: OwnedFile,
  { signal, profileId, authorize, stage }: PeopleSourceFrameOptions,
): Promise<SelectedFrame[]> {
  const profile = faceProfile(profileId)
  const { edge, adaptiveFace } = inputRendition(FACE_ANALYSIS_TASK, profile)
  return createVisualFrames({
    file,
    task: FACE_ANALYSIS_TASK,
    edge,
    adaptiveFace,
    singleFrame: profile?.sampling === 'single-v1',
    signal,
    ...(authorize && { authorize }),
    ...(stage && { stage }),
  })
}

async function assertPeopleSourceAuthorized(authorize?: () => Promise<boolean>): Promise<void> {
  if (authorize && !(await authorize())) throw notFound()
}

function verifiedPeopleStage(authorize?: () => Promise<boolean>): RemoteStage {
  return async (source, options) => {
    await assertPeopleSourceAuthorized(authorize)
    await stageVerifiedPeopleSource(source, options)
  }
}

export async function loadPeopleSourceFrames(
  file: OwnedFile,
  { signal, profileId, authorize }: { signal: AbortSignal; profileId?: string; authorize?: () => Promise<boolean> },
): Promise<SelectedFrame[]> {
  return await createPeopleSourceFrames(file, { signal, profileId, authorize })
}

export function canVerifyPeopleSource(file: OwnedFile): boolean {
  const mimeType = file.mimeType.toLowerCase()
  return (
    hasVerifiedPeopleSource(file) &&
    file.status === 'active' &&
    file.deletedAt === null &&
    hasConnectedAccount(file.connectedAccount, { accountId: file.connectedAccountId, userId: file.userId }) &&
    mediaAllowsTask(mimeType, FACE_ANALYSIS_TASK) &&
    (isVideo(mimeType) || heicMimeTypes.has(mimeType) || sharpMimeTypes.has(mimeType))
  )
}

export async function loadVerifiedPeopleSourceFrames(
  file: OwnedFile,
  { signal, profileId, authorize }: { signal: AbortSignal; profileId?: string; authorize?: () => Promise<boolean> },
): Promise<SelectedFrame[]> {
  if (!canVerifyPeopleSource(file)) throw notFound()
  signal.throwIfAborted()
  await assertPeopleSourceAuthorized(authorize)
  const frames = await createPeopleSourceFrames(file, {
    signal,
    profileId,
    authorize,
    stage: verifiedPeopleStage(authorize),
  })
  signal.throwIfAborted()
  await assertPeopleSourceAuthorized(authorize)
  return frames
}

export function selectFrameByDigest(frames: readonly SelectedFrame[], digest: string): Buffer {
  // WHY: Partial decode can shift frame positions; only the original rendition shares the saved coordinates.
  const preview = frames.find((frame) => frameDigest(frame.encoded) === digest)
  if (!preview) throw notFound()
  return preview.encoded
}

export async function reconstructSourceFrame(
  file: OwnedFile,
  { digest, signal, profileId }: { digest: string; signal: AbortSignal; profileId?: string },
): Promise<Buffer> {
  await assertLegacyPreviewAllowed(file)
  faceProfile(profileId)
  const proof = await captureProviderProof(file, signal)
  const retained = proof === null ? null : await getCanonicalPreview(prisma, {
    proof,
    userId: file.userId, fileId: file.id, sourceVersion: canonicalSourceVersion(file), digest,
  })
  if (retained) return retained
  const frames = await loadPeopleSourceFrames(file, { signal, profileId })
  return selectFrameByDigest(frames, digest)
}

export async function faceThumbnail(
  key: FileKey,
  { box, digest, signal, profileId }: { box: readonly number[]; digest: string; signal?: AbortSignal; profileId?: string },
): Promise<Buffer> {
  const region = parseBox(box)
  const file = await loadOwnedActiveFile(key)
  if (!mediaAllowsTask(file.mimeType, FACE_ANALYSIS_TASK)) throw notFound()
  const timeout = sourceFrameTimeout(signal)
  const preview = await reconstructSourceFrame(file, { digest, signal: timeout, profileId })
  const thumbnail = await externalThumbnail({
    userId: key.userId, preview, box: region, signal: timeout,
    check: async () => {
      if (!sameFileContent(file, await loadOwnedActiveFile(key))) throw notFound()
      return !timeout.aborted
    },
  })
  const current = await loadOwnedActiveFile(key)
  if (!sameFileContent(file, current)) throw notFound()
  return thumbnail
}
