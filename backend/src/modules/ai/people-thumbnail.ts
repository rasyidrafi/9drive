import type { ConnectedAccount, File } from '@prisma/client'
import sharp from 'sharp'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { MAX_INPUT_PIXELS } from '../media-frames/still.js'
import type { SelectedFrame } from './frame-selection.js'
import { frameDigest, inputRendition } from './input-rendition.js'
import { mediaAllowsTask } from './media-task-policy.js'
import { createVisualFrames } from './still-preview.js'

export type OwnedFile = File & { connectedAccount: ConnectedAccount }

const EDGE = 192
const HEADROOM = 0.35
const PREVIEW_TIMEOUT_MS = 15_000
const BOX_COORDINATE_COUNT = 4
export type FaceBox = [number, number, number, number]

function notFound() {
  return new HttpError(HTTP.NOT_FOUND, 'NOT_FOUND', 'Resource not found.')
}

function invalidBox() {
  return new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid face region.')
}

function unavailable() {
  return new HttpError(HTTP.BAD_GATEWAY, 'THUMBNAIL_UNAVAILABLE', 'Could not retrieve image.')
}

export function parseBox(box: readonly number[]): FaceBox {
  const input: unknown = box
  if (!Array.isArray(input) || box.length !== BOX_COORDINATE_COUNT) throw invalidBox()
  const [left, top, right, bottom] = box
  const values = [left, top, right, bottom]
  if (
    !values.every(
      (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1,
    )
  ) {
    throw invalidBox()
  }
  if (!(left < right && top < bottom)) throw invalidBox()
  return [left, top, right, bottom]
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

export async function loadOwnedActiveFile({ userId, fileId }: FileKey): Promise<OwnedFile> {
  if (typeof userId !== 'string' || typeof fileId !== 'string' || !userId || !fileId)
    throw notFound()
  const file = await prisma.file.findFirst({
    where: { id: fileId, userId, status: 'active' },
    include: { connectedAccount: true },
  })
  if (!isOwnedActiveFile(file, { userId, fileId })) throw notFound()
  if (!hasConnectedAccount(file.connectedAccount, { accountId: file.connectedAccountId, userId }))
    throw notFound()
  return file
}

export function sameFileContent(original: OwnedFile, current: OwnedFile): boolean {
  return (
    original.id === current.id &&
    original.userId === current.userId &&
    original.connectedAccountId === current.connectedAccountId &&
    original.provider === current.provider &&
    original.providerFileId === current.providerFileId &&
    original.checksum === current.checksum &&
    original.compressedVersion === current.compressedVersion &&
    original.updatedAt.getTime() === current.updatedAt.getTime() &&
    original.mimeType.toLowerCase() === current.mimeType.toLowerCase() &&
    String(original.sizeBytes) === String(current.sizeBytes)
  )
}

function clamp(value: number, { min, max }: { min: number; max: number }): number {
  return Math.min(max, Math.max(min, value))
}

type CropRect = { left: number; top: number; width: number; height: number }
type FrameSize = { width: number; height: number }

function squareEdge(
  { start, end }: { start: number; end: number },
  { side, frameEdge }: { side: number; frameEdge: number },
) {
  const centered = clamp(Math.floor((start + end) / 2 - side / 2), {
    min: 0,
    max: frameEdge - side,
  })
  if (centered > start) return start
  if (centered + side < end) return end - side
  return centered
}

function cropRect([left, top, right, bottom]: FaceBox, { width, height }: FrameSize): CropRect {
  const faceLeft = Math.floor(left * width)
  const faceTop = Math.floor(top * height)
  const faceRight = Math.ceil(right * width)
  const faceBottom = Math.ceil(bottom * height)
  const faceWidth = faceRight - faceLeft
  const faceHeight = faceBottom - faceTop

  const side = Math.ceil(Math.max(faceWidth, faceHeight) * (1 + 2 * HEADROOM))
  if (side <= width && side <= height) {
    const cropLeft = squareEdge({ start: faceLeft, end: faceRight }, { side, frameEdge: width })
    const cropTop = squareEdge({ start: faceTop, end: faceBottom }, { side, frameEdge: height })
    return { left: cropLeft, top: cropTop, width: side, height: side }
  }

  const padX = HEADROOM * faceWidth
  const padY = HEADROOM * faceHeight
  const cropLeft = clamp(Math.floor(faceLeft - padX), { min: 0, max: width - 1 })
  const cropTop = clamp(Math.floor(faceTop - padY), { min: 0, max: height - 1 })
  const cropRight = clamp(Math.ceil(faceRight + padX), { min: cropLeft + 1, max: width })
  const cropBottom = clamp(Math.ceil(faceBottom + padY), { min: cropTop + 1, max: height })
  return { left: cropLeft, top: cropTop, width: cropRight - cropLeft, height: cropBottom - cropTop }
}

export async function renderCrop(preview: Buffer, box: FaceBox): Promise<Buffer> {
  try {
    const pipeline = () => sharp(preview, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
    const metadata = await pipeline().metadata()
    if (!metadata.width || !metadata.height) throw unavailable()
    return await pipeline()
      .extract(cropRect(box, { width: metadata.width, height: metadata.height }))
      .resize(EDGE, EDGE, { fit: 'inside', withoutEnlargement: true })
      // WHY: Sharp strips metadata by default; preserve that privacy boundary.
      .webp({ quality: 75 })
      .timeout({ seconds: 5 })
      .toBuffer()
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw unavailable()
  }
}

export function sourceFrameTimeout(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(PREVIEW_TIMEOUT_MS)
  return signal !== undefined ? AbortSignal.any([signal, timeout]) : timeout
}

export async function loadPeopleSourceFrames(
  file: OwnedFile,
  signal: AbortSignal,
): Promise<SelectedFrame[]> {
  return await createVisualFrames({
    file,
    task: 'face.analysis',
    edge: inputRendition('face.analysis').edge,
    signal,
  })
}

export function selectFrameByDigest(frames: readonly SelectedFrame[], digest: string): Buffer {
  // WHY: Partial decode can shift frame positions; only the original rendition shares the saved coordinates.
  const preview = frames.find((frame) => frameDigest(frame.encoded) === digest)
  if (!preview) throw notFound()
  return preview.encoded
}

export async function reconstructSourceFrame(
  file: OwnedFile,
  { digest, signal }: { digest: string; signal: AbortSignal },
): Promise<Buffer> {
  const frames = await loadPeopleSourceFrames(file, signal)
  return selectFrameByDigest(frames, digest)
}

export async function faceThumbnail(
  key: FileKey,
  { box, digest, signal }: { box: readonly number[]; digest: string; signal?: AbortSignal },
): Promise<Buffer> {
  const region = parseBox(box)
  const file = await loadOwnedActiveFile(key)
  if (!mediaAllowsTask(file.mimeType, 'face.analysis')) throw notFound()
  const preview = await reconstructSourceFrame(file, { digest, signal: sourceFrameTimeout(signal) })
  const thumbnail = await renderCrop(preview, region)
  const current = await loadOwnedActiveFile(key)
  if (!sameFileContent(file, current)) throw notFound()
  return thumbnail
}
