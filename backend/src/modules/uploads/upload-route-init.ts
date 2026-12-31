import type { Response } from 'express'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { initS3Multipart, multipartInitRequest, type MultipartInitRequest, replayMultipartInit } from './s3-multipart-init.js'
import { assertNoUploadConflict, type UploadAdmission, type UploadSessionInput } from './upload-admission.js'
import { nonEmptyOrNull, parseResumableInit, resumableSizeFailure } from './upload-request.js'
import { selectAccount } from './upload-route-account.js'

async function selectInitAccount({ folderId, userId, sizeBytes }: UploadSessionInput, requestedAccountId: string | null) {
  const folder = folderId === null ? null : await prisma.folder.findFirstOrThrow({
    where: { id: folderId, userId, deletedAt: null },
    select: { connectedAccountId: true },
  })
  const targetAccountId = nonEmptyOrNull(folder?.connectedAccountId) ?? requestedAccountId
  return await selectAccount({ userId, sizeBytes, targetAccountId })
}

async function replayWhenFull(data: UploadAdmission, request: MultipartInitRequest | undefined) {
  try {
    await assertNoUploadConflict(prisma, data)
  } catch (error) {
    // WHY: The matching hold itself may have won admission while this request was routing.
    const replay = await replayMultipartInit(data.userId, request)
    if (replay) return replay
    throw error
  }
  return await replayMultipartInit(data.userId, request)
}

export async function initializeUpload(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const body = parseResumableInit(req.body)
  const sizeBytes = BigInt(body.sizeBytes)
  const failure = resumableSizeFailure(sizeBytes, BigInt(env.MAX_UPLOAD_BYTES))
  if (failure) return res.status(HTTP.BAD_REQUEST).json(failure)
  const data = {
    userId,
    folderId: nonEmptyOrNull(body.folderId),
    fileName: body.fileName,
    mimeType: body.mimeType,
    sizeBytes,
    expectedSha256: body.sha256,
    allowDuplicate: body.allowDuplicate,
  }
  const requestedAccountId = nonEmptyOrNull(body.targetAccountId)
  const request = body.requestId === undefined ? undefined : multipartInitRequest(data, {
    requestId: body.requestId,
    targetAccountId: requestedAccountId,
  })
  // WHY: A matching request already owns a hold; don't re-run routing, quota or duplicate admission.
  const replay = await replayMultipartInit(userId, request)
  if (replay) return res.status(HTTP.CREATED).json(replay)
  const account = await selectInitAccount(data, requestedAccountId)
  if (!account) {
    const concurrent = await replayWhenFull(data, request)
    if (concurrent) return res.status(HTTP.CREATED).json(concurrent)
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE',
      message: 'No connected storage account has enough space.',
    })
  }
  const session = await initS3Multipart({ ...data, request }, account.id)
  return res.status(HTTP.CREATED).json(session)
}
