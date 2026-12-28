import { animationDelaysMs } from '../media-frames/animation-timing.js'
import type { File } from '@prisma/client'
import { extractCaptureDate } from '../media-frames/capture-date.js'
import { prisma } from '../../config/prisma.js'

export { captureDateFromTags, extractCaptureDate } from '../media-frames/capture-date.js'

function canIndexCaptureDate(file: Partial<File> | null | undefined): boolean {
  return typeof file?.id === 'string' && file.id !== ''
    && typeof file.userId === 'string' && file.userId !== ''
    && !file.mediaIndexedAt && file.mimeType?.toLowerCase().startsWith('image/') === true
}

function validCreationDate(date: Date): Date | null {
  return date instanceof Date && !Number.isNaN(date.getTime()) ? date : null
}

export async function recordCaptureDate(file: File, input: Buffer): Promise<void> {
  try {
    if (!canIndexCaptureDate(file)) return

    await recordCaptureMetadata(file, { capturedAt: await extractCaptureDate(input), delays: await animationDelaysMs(file.mimeType, input) })
  } catch {
    // WHY: Capture date enrichment is optional.
  }
}

export async function recordCaptureMetadata(file: File, { capturedAt, delays }: { capturedAt: Date | null; delays?: number[] }) {
  try {
    if (!canIndexCaptureDate(file)) return
    const galleryAt = capturedAt ?? validCreationDate(file.createdAt)

    // WHY: Owner/active guards protect the row; index state and updatedAt prevent stale or repeated writes.
    await prisma.file.updateMany({
      where: {
        id: file.id,
        userId: file.userId,
        status: 'active',
        mediaIndexedAt: null,
        updatedAt: file.updatedAt,
      },
      data: {
        ...(capturedAt ? { capturedAt } : {}),
        ...(galleryAt ? { galleryAt } : {}),
        animationDelaysMs: delays,
        mediaIndexedAt: new Date(),
        // WHY: Pin Prisma's @updatedAt so metadata enrichment does not invalidate media caches.
        updatedAt: file.updatedAt,
      },
    })
  } catch {
    // DESIGN: Enrichment must not break media delivery or log private data; later requests can retry.
  }
}
