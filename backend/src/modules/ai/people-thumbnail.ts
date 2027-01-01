import type { ConnectedAccount, File, Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { assertOriginalPreviewAllowed, isPreviewPending } from '../verification/restrictions.js'
import { inputRendition } from './input-rendition.js'
import { mediaAllowsTask } from './media-task-policy.js'
import { parseBox as parseCropBox, type FaceBox } from './people-crop.js'
import { getProfile } from './profile-catalog.js'
import { historicalProfile } from './profiles.js'
import { resultSourceVersion } from './result-source.js'
import { getPublishedCanonicalPreview } from './canonical-preview.js'
import type { WebpReceipt } from './still-preview-remote.js'
import { createVisualFrames } from './still-preview.js'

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
  await assertOriginalPreviewAllowed(file)
  return file
}

export async function loadOwnedActiveFileTx(tx: Prisma.TransactionClient, input: FileKey): Promise<OwnedFile> {
  const file = await findOwnedActiveFile(tx, input)
  if (await isPreviewPending(file)) {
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

function faceProfile(profileId?: string) {
  const profile = profileId === undefined ? undefined : historicalProfile(profileId) ?? getProfile(profileId)
  if (profileId !== undefined && profile?.task !== FACE_ANALYSIS_TASK) throw notFound()
  return profile
}

export async function reconstructSourceFrame(file: OwnedFile, { digest, signal, profileId, authorize }: {
  digest: string; signal: AbortSignal; profileId: string; authorize: () => Promise<boolean>
}): Promise<WebpReceipt> {
  await assertOriginalPreviewAllowed(file)
  const profile = faceProfile(profileId)
  if (!mediaAllowsTask(file.mimeType, FACE_ANALYSIS_TASK) || !await authorize()) throw notFound()
    const stored = await getPublishedCanonicalPreview(prisma, { userId: file.userId, fileId: file.id, digest })
    if (stored) return stored
  const { edge, adaptiveFace } = inputRendition(FACE_ANALYSIS_TASK, profile)
  // WHY: Reconstruction stays on face-v2; event-mode crops resolve from their stored canonical receipt.
  const frames = await createVisualFrames({
    file, task: FACE_ANALYSIS_TASK, edge, adaptiveFace, singleFrame: profile?.sampling === 'single-v1',
    signal, authorize,
  })
  // WHY: A rerender can select a different frame. Never apply saved coordinates to another canvas.
  const exact = frames.find(frame => frame.digest === digest)
  if (!exact) throw notFound()
  return { key: exact.key, bytes: exact.bytes, digest: exact.digest, mime: exact.mime }
}
