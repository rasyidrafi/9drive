import type { UploadSession } from '@prisma/client'
import type { Response } from 'express'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { ensureGoogleAppFolder } from '../google/google.service.js'
import {
  discardUploadResponse,
  googleAuthorization,
  GOOGLE_OPERATION_MS,
  requireGoogleSessionUrl,
} from './google-session.js'
import { initS3Multipart, S3_MULTIPART_THRESHOLD } from './s3-multipart.js'
import { nonEmptyOrNull, parseResumableInit, resumableSizeFailure } from './upload-request.js'
import { selectAccount, type SelectedStorageAccount } from './upload-route-account.js'

type SessionInput = Pick<
  UploadSession,
  'userId' | 'folderId' | 'fileName' | 'mimeType' | 'sizeBytes'
>
type SessionOptions = { data: SessionInput; parent?: string | null }
const GOOGLE_INIT =
  'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,md5Checksum'

async function startGoogleSession(account: SelectedStorageAccount, options: SessionOptions) {
  const { data, parent } = options
  const targetParentId = await ensureGoogleAppFolder(account, parent)
  const authorization = await googleAuthorization(account)
  const response = await fetch(GOOGLE_INIT, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(GOOGLE_OPERATION_MS),
    headers: {
      Authorization: authorization,
      'Content-Type': 'application/json',
      'X-Upload-Content-Type': data.mimeType,
      'X-Upload-Content-Length': data.sizeBytes.toString(),
    },
    body: JSON.stringify({ name: data.fileName, parents: [targetParentId] }),
  })
  // WHY: Only Location is needed; a provider error body can contain private session information.
  discardUploadResponse(response)
  if (!response.ok)
    throw new HttpError(HTTP.BAD_GATEWAY, 'UPLOAD_INIT_FAILED', 'Could not start the upload.')
  const googleSessionUri = requireGoogleSessionUrl(response.headers.get('location'))
  return await prisma.uploadSession.create({
    data: { ...data, targetConnectedAccountId: account.id, status: 'uploading', googleSessionUri },
  })
}

async function startSession(account: SelectedStorageAccount, options: SessionOptions) {
  const { data } = options
  if (account.provider === 's3' && data.sizeBytes > S3_MULTIPART_THRESHOLD)
    return await initS3Multipart(data, account.id)
  const session =
    account.provider === 'google_drive'
      ? await startGoogleSession(account, options)
      : await prisma.uploadSession.create({
          data: { ...data, targetConnectedAccountId: account.id, status: 's3_ready' },
        })
  return { sessionId: session.id, provider: account.provider, offset: 0 }
}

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
          select: { connectedAccountId: true, providerFolderId: true },
        })
  const targetAccountId = nonEmptyOrNull(folder?.connectedAccountId) ?? body.targetAccountId
  const account = await selectAccount({ userId, sizeBytes, targetAccountId })
  if (!account)
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE',
      message: 'No connected storage account has enough space.',
    })
  const data = { userId, folderId, fileName: body.fileName, mimeType: body.mimeType, sizeBytes }
  const session = await startSession(account, { data, parent: folder?.providerFolderId })
  return res.status(HTTP.CREATED).json(session)
}
