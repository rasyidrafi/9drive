import { Prisma, type UploadSession } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { UPLOAD_EXPIRY_MS } from './upload-state.js'

export const GOOGLE_INITIALIZING = 'google_initializing'
const activeStatuses = [
  GOOGLE_INITIALIZING,
  'uploading',
  'google_busy',
  's3_form',
  's3_ready',
  's3_sending',
  's3_multipart',
  's3_busy',
]

export type UploadSessionInput = Pick<
  UploadSession,
  'userId' | 'folderId' | 'fileName' | 'mimeType' | 'sizeBytes' | 'expectedSha256'
>

export type UploadAdmission = Pick<UploadSessionInput, 'expectedSha256' | 'userId'> & {
  allowDuplicate?: boolean
}

export async function assertNoUploadConflict(
  tx: Prisma.TransactionClient,
  { userId, expectedSha256, allowDuplicate }: UploadAdmission,
) {
  if (allowDuplicate === true) return
  const cutoff = new Date(Date.now() - UPLOAD_EXPIRY_MS)
  // WHY: Read the session first so atomic publication cannot slip between the two reads.
  const session = await tx.uploadSession.findFirst({
    where: {
      userId,
      expectedSha256,
      status: { in: activeStatuses },
      OR: [
        { s3UpdatedAt: { gte: cutoff } },
        // WHY: A zero activity stamp can mean a single-part PUT is immediately recoverable.
        { createdAt: { gte: cutoff } },
      ],
    },
    select: { id: true },
  })
  const file = await tx.file.findFirst({
    where: {
      userId,
      deletedAt: null,
      status: 'active',
      OR: [
        { originalSha256: expectedSha256 },
        { contentSha256: expectedSha256 },
        { pendingSha256: expectedSha256 },
      ],
    },
    select: { id: true },
  })
  if (file) throw new HttpError(HTTP.CONFLICT, 'DUPLICATE_FILE', 'This file already exists.')
  if (session)
    throw new HttpError(HTTP.CONFLICT, 'UPLOAD_IN_PROGRESS', 'This file is already being uploaded.')
}

export async function assertUploadAdmission(tx: Prisma.TransactionClient, admission: UploadAdmission) {
  if (admission.allowDuplicate === true) return
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${admission.userId} FOR UPDATE`
  await assertNoUploadConflict(tx, admission)
}

export async function admitUpload<T>(
  admission: UploadAdmission,
  insert: (tx: Prisma.TransactionClient) => Promise<T>,
) {
  if (admission.allowDuplicate === true) return await insert(prisma)
  return await prisma.$transaction(
    async (tx) => {
      await assertUploadAdmission(tx, admission)
      return await insert(tx)
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
  )
}
