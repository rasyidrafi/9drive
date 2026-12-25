import type { ConnectedAccount, File } from '@prisma/client'
import sharp from 'sharp'
import { prisma } from '../../../config/prisma.js'
import { HttpError } from '../../../utils/http-error.js'
import { createVisualFrames } from '../still-preview.js'
import { frameDigest } from '../input-rendition.js'
import { mediaAllowsTask } from '../media-task-policy.js'
import { MAX_INPUT_PIXELS } from '../../media-frames/still.js'

type OwnedFile = File & { connectedAccount: ConnectedAccount }

/**
 * Privacy-safe face crop for a People cover/review thumbnail.
 *
 * `box` is a normalized `[left, top, right, bottom]` detection in the
 * oriented still coordinates a face analysis was run against (the bounded
 * 1536px preview rendition). The crop is rendered from that same rendition
 * (`createVisualFrames`), so box coordinates, orientation and downscaling
 * stay in one basis instead of re-decoding the original under a second
 * orientation. Rendering is in memory only: the still preview is bounded,
 * carries no disk cache and performs no capture-date enrichment, and the
 * crop is re-encoded as metadata-free WebP. Nothing here writes to disk
 * or to the database, and no error or log line includes the box, file
 * name, or provider identifier.
 *
 * Ownership and active state are validated against a fresh row before any
 * provider bytes are fetched, and the content-bearing identity of the file
 * is re-validated after rendering so a file deleted, transferred or
 * replaced while the crop runs fails closed instead of being served.
 * People-specific eligibility (consent, visibility, membership) remains
 * the caller's responsibility, before and after this call.
 */

const EDGE = 192
// Headroom added on every side, as a fraction of the larger face dimension.
const HEADROOM = 0.35
const PREVIEW_EDGE = 1536

function notFound() {
  return new HttpError(404, 'NOT_FOUND', 'Resource not found.')
}

function invalidBox() {
  return new HttpError(400, 'VALIDATION_ERROR', 'Invalid face region.')
}

function unavailable() {
  return new HttpError(502, 'THUMBNAIL_UNAVAILABLE', 'Could not retrieve image.')
}

function parseBox(box: readonly number[]): [number, number, number, number] {
  if (!Array.isArray(box) || box.length !== 4) throw invalidBox()
  const [left, top, right, bottom] = box
  const values = [left, top, right, bottom]
  if (!values.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) {
    throw invalidBox()
  }
  if (!(left < right && top < bottom)) throw invalidBox()
  return [left, top, right, bottom]
}

async function loadOwnedActiveFile(userId: string, fileId: string): Promise<OwnedFile> {
  if (typeof userId !== 'string' || typeof fileId !== 'string' || !userId || !fileId) throw notFound()
  const file = await prisma.file.findFirst({
    where: { id: fileId, userId, status: 'active' },
    include: { connectedAccount: true },
  })
  // Strict (case-sensitive) re-checks: MySQL collations may compare loosely,
  // so equality is enforced in JS against the freshly loaded row — the same
  // pattern as the AI input rendition.
  if (!file || file.id !== fileId || file.userId !== userId || file.status !== 'active' || file.deletedAt != null) {
    throw notFound()
  }
  const account = file.connectedAccount
  if (!account || account.id !== file.connectedAccountId || account.userId !== userId || account.status !== 'connected') {
    throw notFound()
  }
  return file
}

// Content identity of the file the crop was rendered from. Metadata-only
// touches (e.g. starring) do not change the pixels and stay eligible.
function sameFileContent(a: OwnedFile, b: OwnedFile): boolean {
  return a.id === b.id
    && a.userId === b.userId
    && a.connectedAccountId === b.connectedAccountId
    && a.provider === b.provider
    && a.providerFileId === b.providerFileId
    && a.checksum === b.checksum
    && a.mimeType.toLowerCase() === b.mimeType.toLowerCase()
    && String(a.sizeBytes) === String(b.sizeBytes)
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

interface CropRect { left: number; top: number; width: number; height: number }

/**
 * Pixel crop for a normalized face box on a `width`×`height` preview:
 * a square containing the face plus bounded (35%) headroom, centered on
 * the face and shifted back inside the frame at the edges. When that
 * square cannot fit the frame (a face wider/taller than the short edge),
 * fall back to the face rectangle expanded by the same headroom and
 * clamped to the frame, so the face itself is never clipped.
 */
function cropRect(
  left: number, top: number, right: number, bottom: number, width: number, height: number,
): CropRect {
  const faceLeft = Math.floor(left * width)
  const faceTop = Math.floor(top * height)
  const faceRight = Math.ceil(right * width)
  const faceBottom = Math.ceil(bottom * height)
  const faceWidth = faceRight - faceLeft
  const faceHeight = faceBottom - faceTop

  const side = Math.ceil(Math.max(faceWidth, faceHeight) * (1 + 2 * HEADROOM))
  if (side <= width && side <= height) {
    const centerX = (faceLeft + faceRight) / 2
    const centerY = (faceTop + faceBottom) / 2
    let cropLeft = clamp(Math.floor(centerX - side / 2), 0, width - side)
    let cropTop = clamp(Math.floor(centerY - side / 2), 0, height - side)
    // Rounding/clamping at the frame edge must never shave the face: the
    // square is at least the face size, so containing it stays in frame.
    if (cropLeft > faceLeft) cropLeft = faceLeft
    else if (cropLeft + side < faceRight) cropLeft = faceRight - side
    if (cropTop > faceTop) cropTop = faceTop
    else if (cropTop + side < faceBottom) cropTop = faceBottom - side
    return { left: cropLeft, top: cropTop, width: side, height: side }
  }

  const padX = HEADROOM * faceWidth
  const padY = HEADROOM * faceHeight
  const cropLeft = clamp(Math.floor(faceLeft - padX), 0, width - 1)
  const cropTop = clamp(Math.floor(faceTop - padY), 0, height - 1)
  const cropRight = clamp(Math.ceil(faceRight + padX), cropLeft + 1, width)
  const cropBottom = clamp(Math.ceil(faceBottom + padY), cropTop + 1, height)
  return { left: cropLeft, top: cropTop, width: cropRight - cropLeft, height: cropBottom - cropTop }
}

export async function faceThumbnail(userId: string, fileId: string, box: readonly number[], digest: string): Promise<Buffer> {
  // Validate the (untrusted, possibly stale) box before any database or
  // provider access.
  const [left, top, right, bottom] = parseBox(box)
  const file = await loadOwnedActiveFile(userId, fileId)

  if (!mediaAllowsTask(file.mimeType, 'face.analysis')) throw notFound()
  const frames = await createVisualFrames(file, 'face.analysis', PREVIEW_EDGE, AbortSignal.timeout(15_000))
  // Selection can vary after a partial decode. Never apply a saved box to
  // another moment, even if it occupies the same position in the sequence.
  const preview = frames.find(frame => frameDigest(frame) === digest)
  if (!preview) throw notFound()

  let thumbnail: Buffer
  try {
    const pipeline = () => sharp(preview, { limitInputPixels: MAX_INPUT_PIXELS, pages: 1 })
    const metadata = await pipeline().metadata()
    if (!metadata.width || !metadata.height) throw unavailable()
    thumbnail = await pipeline()
      .extract(cropRect(left, top, right, bottom, metadata.width, metadata.height))
      .resize(EDGE, EDGE, { fit: 'inside', withoutEnlargement: true })
      // Metadata is stripped by default; never call withMetadata/keepMetadata.
      .webp({ quality: 75 })
      .timeout({ seconds: 5 })
      .toBuffer()
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw unavailable()
  }

  const current = await loadOwnedActiveFile(userId, fileId)
  if (!sameFileContent(file, current)) throw notFound()
  return thumbnail
}
