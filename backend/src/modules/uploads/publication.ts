import type { HeadObjectCommandOutput } from '@aws-sdk/client-s3'
import type { Prisma, UploadSession } from '@prisma/client'
import { env } from '../../config/env.js'

export const UPLOAD_MEDIA_PRIORITY = 50
export const S3_UPLOAD_SESSION_METADATA_KEY = '9drive-upload-session'

// WHY: A lost completion response is safe to recover only for this exact upload and byte count.
export function matchesUploadedObject(
  object: Pick<HeadObjectCommandOutput, 'Metadata' | 'ContentLength'>,
  session: Pick<UploadSession, 'id' | 'sizeBytes'>,
) {
  const { [S3_UPLOAD_SESSION_METADATA_KEY]: marker } = object.Metadata ?? {}
  return marker === session.id && object.ContentLength === Number(session.sizeBytes)
}

/* WHY: Persist the event with the file, never via an after-response callback.
 * Core-only uploads and provider syncs must not be picked up on a later opt-in. */
export async function uploadPublication(tx: Prisma.TransactionClient): Promise<{ uploadedAt?: Date }> {
  if (!env.AI_ENABLED) return {}
  // WHY: Use the same clock as the consent windows, even with multiple API hosts.
  const [publication] = await tx.$queryRaw<{ uploadedAt: Date }[]>`SELECT UTC_TIMESTAMP(3) AS uploadedAt`
  return publication
}

export async function resumablePublication(tx: Prisma.TransactionClient, session: UploadSession) {
  return { ...await uploadPublication(tx), verifyAfter: new Date(), pendingSha256: session.expectedSha256 }
}
