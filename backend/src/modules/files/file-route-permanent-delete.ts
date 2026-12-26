import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { google } from '../google/google-sdk.js'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { createAuditLog } from '../../utils/audit.js'
import { HTTP } from '../../utils/http-status.js'
import { getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { deleteS3Object, syncS3Quota } from '../s3/s3.service.js'
import { batchFileSchema } from './file-route-batch.js'

type DeleteFile = Prisma.FileGetPayload<{ include: { connectedAccount: true } }>
type BatchFailure = { fileId: string; message: string }
type DeleteBatchState = {
  ownerId: string
  deletedIds: string[]
  syncedAccountIds: Set<string>
  failed: BatchFailure[]
}

async function deleteProviderFile(file: DeleteFile) {
  if (file.provider === 's3') {
    await deleteS3Object(file)
    return
  }
  const auth = await getAuthedGoogleClient(file.connectedAccount)
  const drive = google.drive({ version: 'v3', auth })
  await drive.files.delete({ fileId: file.providerFileId })
}

async function deletePermanentlyOne(input: { file: DeleteFile; state: DeleteBatchState }) {
  const { file, state } = input
  try {
    await deleteProviderFile(file)
    state.deletedIds.push(file.id)
    state.syncedAccountIds.add(file.connectedAccountId)
    await createAuditLog(state.ownerId, {
      action: 'PERMANENT_DELETE_FILE',
      entityType: 'file',
      entityId: file.id,
      metadata: {
        name: file.name,
      },
    })
  } catch (error) {
    state.failed.push({
      fileId: file.id,
      message: error instanceof Error ? error.message : 'Delete failed',
    })
  }
}

async function syncDeletedAccounts(input: { files: DeleteFile[]; syncedAccountIds: Set<string> }) {
  for (const accountId of input.syncedAccountIds) {
    const account = input.files.find(
      (file) => file.connectedAccountId === accountId,
    )?.connectedAccount
    if (account?.provider === 's3') {
      await syncS3Quota(accountId).catch(() => undefined)
    } else {
      await syncGoogleQuota(accountId).catch(() => undefined)
    }
  }
}

export async function deleteBatchFilesPermanently(req: AuthRequest, res: Response) {
  const userId = authenticatedUser(req).id
  const body = batchFileSchema.parse(req.body)
  const files = await prisma.file.findMany({
    where: { id: { in: body.fileIds }, userId, status: 'deleted' },
    include: { connectedAccount: true },
  })
  const state: DeleteBatchState = {
    ownerId: userId,
    deletedIds: [],
    syncedAccountIds: new Set(),
    failed: [],
  }
  for (const file of files) {
    await deletePermanentlyOne({ file, state })
  }
  if (state.deletedIds.length > 0) {
    await prisma.file.deleteMany({ where: { id: { in: state.deletedIds }, userId } })
  }
  await syncDeletedAccounts({ files, syncedAccountIds: state.syncedAccountIds })
  if (state.deletedIds.length === 0 && state.failed.length > 0) {
    return res.status(HTTP.BAD_REQUEST).json({
      code: 'FILES_DELETE_FAILED',
      message: 'No files were permanently deleted.',
      deleted: 0,
      failed: state.failed,
    })
  }
  return res.json({ status: 'ok', deleted: state.deletedIds.length, failed: state.failed })
}
