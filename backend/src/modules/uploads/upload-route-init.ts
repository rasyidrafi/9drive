import type { Response } from 'express'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { initS3Multipart } from './s3-multipart.js'
import { assertNoUploadConflict } from './upload-admission.js'
import { nonEmptyOrNull, parseResumableInit, resumableSizeFailure } from './upload-request.js'
import { selectAccount } from './upload-route-account.js'

export async function initializeUpload(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const body = parseResumableInit(req.body)
  const sizeBytes = BigInt(body.sizeBytes)
  const failure = resumableSizeFailure(sizeBytes, BigInt(env.MAX_UPLOAD_BYTES))
  if (failure) return res.status(HTTP.BAD_REQUEST).json(failure)
  const folderId = nonEmptyOrNull(body.folderId)
  const folder =
    folderId === null
      ? null
      : await prisma.folder.findFirstOrThrow({
          where: { id: folderId, userId, deletedAt: null },
          select: { connectedAccountId: true },
        })
  const targetAccountId = nonEmptyOrNull(folder?.connectedAccountId) ?? body.targetAccountId
  const account = await selectAccount({ userId, sizeBytes, targetAccountId })
  if (!account) {
    // WHY: A matching multipart hold may itself be why no account has space.
    await assertNoUploadConflict(prisma, {
      userId,
      expectedSha256: body.sha256,
      allowDuplicate: body.allowDuplicate,
    })
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE',
      message: 'No connected storage account has enough space.',
    })
  }
  const data = {
    userId,
    folderId,
    fileName: body.fileName,
    mimeType: body.mimeType,
    sizeBytes,
    expectedSha256: body.sha256,
  }
  const session = await initS3Multipart({ ...data, allowDuplicate: body.allowDuplicate }, account.id)
  return res.status(HTTP.CREATED).json(session)
}
