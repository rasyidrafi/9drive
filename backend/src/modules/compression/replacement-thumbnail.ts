import type { Prisma } from '@prisma/client'
import { thumbnailArtifact } from '../media/artifact.js'
import { taskFor } from '../media/queue.js'
import { activeThumbnailOverride, sourceVersion, type ThumbnailSource } from '../media/version.js'
import { manualFrameKind } from '../renditions/queue.js'

export function overrideSource(file: ThumbnailSource, { version, mimeType }: { version: string; mimeType: string }) {
  const kind = manualFrameKind(file)
  return kind !== undefined && kind === manualFrameKind({ mimeType }) && activeThumbnailOverride(file) !== undefined
    ? version : null
}

// WHY: Only called under the file lock for a verified, full-content compression of the same file.
// WHY: Keep the job ID: the immutable WebP receipt is scoped to it, not to the new video key.
export async function carryThumbnail(tx: Prisma.TransactionClient, { file, next }: { file: ThumbnailSource; next: { version: string; mimeType: string } }) {
  const task = taskFor(next.mimeType)
  const scope = { fileId: file.id, userId: file.userId }
  const rows = task && task === taskFor(file.mimeType) ? await tx.mediaJob.findMany({
    where: { ...scope, task, sourceVersion: sourceVersion(file), status: 'completed', outputKey: { not: null } },
    select: { id: true, outputKey: true, outputBytes: true, updatedAt: true },
    orderBy: { updatedAt: 'desc' },
  }) : []
  const keep = rows.find(row => thumbnailArtifact(row) !== null)
  await tx.mediaJob.deleteMany({ where: keep ? { ...scope, id: { not: keep.id } } : scope })
  if (!keep) return false
  await tx.mediaJob.update({
    where: { ...scope, id: keep.id, status: 'completed', updatedAt: keep.updatedAt, outputKey: keep.outputKey },
    data: { sourceVersion: next.version, sourceEtag: null },
  })
  return true
}
