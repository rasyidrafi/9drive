import type { Prisma } from '@prisma/client'
import { overrideArtifact } from '../media/artifact.js'

export const clearRequest = {
  requestId: null, requestSource: null, requestTimestampMs: null, requestX: null, requestY: null,
  requestStatus: null, claimToken: null, claimExpiresAt: null,
}

// WHY: The caller has locked the authorized file. Restore pointers, never copy image bytes.
export async function restoreFrame(tx: Prisma.TransactionClient, { identity, position }: { identity: {
  fileId: string; sourceVersion: string; timestampMs: number
}; position: { x: number; y: number } }) {
  const saved = await tx.savedFrame.findUnique({ where: { fileId_sourceVersion_timestampMs: identity } })
  if (!saved) return false
  const thumbnailReceipt = overrideArtifact('thumbnail', saved.thumbnailReceipt)
  const posterReceipt = overrideArtifact('poster', saved.posterReceipt)
  if (!thumbnailReceipt || !posterReceipt) return false
  const { fileId, sourceVersion, timestampMs } = identity
  const data = { ...clearRequest, version: saved.version, timestampMs, thumbnailReceipt, posterReceipt }
  await tx.thumbnailOverride.upsert({ where: { fileId }, create: { fileId, ...data }, update: data })
  await tx.file.update({ where: { id: fileId }, data: { thumbnailOverrideSource: sourceVersion,
    thumbnailOverrideVersion: saved.version, thumbnailPositionX: position.x, thumbnailPositionY: position.y } })
  return true
}
