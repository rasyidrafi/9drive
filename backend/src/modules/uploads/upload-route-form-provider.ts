import { enqueueRecoveryInTransaction, recoveryEnabled } from '../recovery/job.js'
import { google } from '../google/google-sdk.js'
import { prisma } from '../../config/prisma.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient } from '../google/google.service.js'
import { buildS3ObjectKey, type getS3ConfigForAccount, syncS3Quota } from '../s3/s3.service.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'
import { deleteFormS3Object, uploadFormS3Object } from './form-s3-upload.js'
import { recordS3Usage } from './s3-multipart.js'
import { UPLOAD_MEDIA_PRIORITY, uploadPublication } from './publication.js'
import type { SelectedStorageAccount } from './upload-route-account.js'
import { nonEmptyOr, ZERO_BYTES, uploadFailureDetails, type UploadMeta } from './upload-request.js'
import type { FormUploadBody } from './form-upload-stream.js'

type S3Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>
type PreparedS3Upload = PreparedUpload & { config: S3Config }
type VerifiedContent = ReturnType<FormUploadBody['assertValidated']>

export type UploadCleanup = {
  sessionId?: string
  reservedAccountId?: string
  reservedBytes?: bigint
  provisionalFileId?: string
  cleanupProvider?: () => Promise<unknown>
  refreshAfterCleanupFailure?: () => void
}

export type PreparedUpload = {
  userId: string
  account: SelectedStorageAccount
  folderId: string | null
  fileName: string
  meta: UploadMeta
  prepared: FormUploadBody
  fileDone: Promise<void>
  signal: AbortSignal
  cleanup: UploadCleanup
  s3AccountsToSync: Set<string>
  config: S3Config | null
  capped: boolean
  sessionId: string
}

export async function cleanupUploadFailure(options: {
  reservedBytesByAccount: Map<string, bigint>
  cleanup: UploadCleanup
  failure: unknown
}) {
  const { reservedBytesByAccount, cleanup, failure } = options
  if (cleanup.cleanupProvider !== undefined) {
    await cleanup.cleanupProvider().catch(() => {
      console.warn('[upload] provider cleanup failed')
      cleanup.refreshAfterCleanupFailure?.()
    })
  }
  if (cleanup.provisionalFileId !== undefined) {
    await prisma.file.deleteMany({ where: { id: cleanup.provisionalFileId, status: 'uploading' } }).catch(() => undefined)
  }
  if (cleanup.reservedAccountId !== undefined && cleanup.reservedBytes !== undefined) {
    const previous = reservedBytesByAccount.get(cleanup.reservedAccountId) ?? ZERO_BYTES
    reservedBytesByAccount.set(cleanup.reservedAccountId, previous - cleanup.reservedBytes)
  }
  if (cleanup.sessionId !== undefined) {
    const errorMessage = uploadFailureDetails(failure).message
    await prisma.uploadSession.updateMany({
      where: { id: cleanup.sessionId, status: { in: ['s3_form', 'uploading'] } },
      data: { status: 'failed', errorMessage },
    }).catch(() => undefined)
  }
}

function contentFields({ sha256, sizeBytes }: VerifiedContent) {
  return { contentSha256: sha256, originalSha256: sha256, sizeBytes, originalSizeBytes: sizeBytes }
}

async function publishS3Upload(options: { input: PreparedS3Upload; provisionalFileId: string; providerFileId: string; verified: VerifiedContent }) {
  const { input, provisionalFileId, providerFileId, verified } = options
  const { account, config, signal, capped, sessionId } = input
  return await prisma.$transaction(async tx => {
    signal.throwIfAborted()
    if (capped) await recordS3Usage(tx, { accountId: account.id, quota: config.quotaBytes, size: verified.sizeBytes })
    const updated = await tx.file.update({
      where: { id: provisionalFileId },
      data: { providerFileId, status: 'active', ...await uploadPublication(tx), ...contentFields(verified) },
    })
    await enqueueInTransaction(tx, { file: updated, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, updated)
    await enqueueRecoveryInTransaction(tx, { file: updated, enabled: recoveryEnabled() })
    signal.throwIfAborted()
    await tx.uploadSession.update({ where: { id: sessionId }, data: { status: 'completed', completedAt: new Date() } })
    return updated
  })
}

export async function completeS3Upload(input: PreparedS3Upload) {
  const { userId, account, folderId, fileName, meta, prepared, fileDone, signal, cleanup, config, capped } = input
  const provisionalFile = await prisma.file.create({
    data: {
      ...prepared.captureFields, userId, connectedAccountId: account.id, folderId, provider: 's3',
      providerFileId: 'pending', name: fileName, mimeType: prepared.mimeType, sizeBytes: meta.sizeBytes, status: 'uploading',
    },
  })
  cleanup.provisionalFileId = provisionalFile.id
  const providerFileId = buildS3ObjectKey(config, { userId, fileId: provisionalFile.id, fileName })
  cleanup.cleanupProvider = () => deleteFormS3Object(config, providerFileId)
  await uploadFormS3Object(config, { key: providerFileId, body: prepared.body, mimeType: prepared.mimeType, size: meta.sizeBytes, signal })
  const verified = prepared.assertValidated()
  await fileDone
  signal.throwIfAborted()
  const file = await publishS3Upload({ input, provisionalFileId: provisionalFile.id, providerFileId, verified })
  if (capped) syncS3Quota(account.id).catch(() => undefined)
  else input.s3AccountsToSync.add(account.id)
  return file
}

async function resolveGoogleParent({ account, folderId, userId }: PreparedUpload) {
  const appFolderId = await ensureGoogleAppFolder(account)
  if (folderId === null) return appFolderId
  const folderRecord = await prisma.folder.findFirst({ where: { id: folderId, userId } })
  return nonEmptyOr(folderRecord?.providerFolderId, appFolderId)
}

export async function completeGoogleUpload(input: PreparedUpload) {
  const { userId, account, folderId, fileName, prepared, fileDone, signal, cleanup, sessionId } = input
  const auth = await getAuthedGoogleClient(account)
  const drive = google.drive({ version: 'v3', auth })
  const targetParentId = await resolveGoogleParent(input)
  const uploaded = await drive.files.create({
    requestBody: { name: fileName, parents: [targetParentId] },
    media: { mimeType: prepared.mimeType, body: prepared.body },
    fields: 'id,name,mimeType,size,md5Checksum',
  }, { signal })
  const providerFileId = uploaded.data.id
  if (typeof providerFileId !== 'string' || providerFileId.trim() === '') throw new Error('Upload returned no file ID')
  cleanup.cleanupProvider = () => drive.files.delete({ fileId: providerFileId })
  const verified = prepared.assertValidated()
  await fileDone
  signal.throwIfAborted()
  const uploadedName = uploaded.data.name ?? fileName
  const uploadedMimeType = uploaded.data.mimeType ?? prepared.mimeType
  return await prisma.$transaction(async tx => {
    signal.throwIfAborted()
    const published = await tx.file.create({
      data: {
        ...prepared.captureFields, ...await uploadPublication(tx), userId, connectedAccountId: account.id,
        folderId, localPlacement: true, provider: 'google_drive', providerFileId, name: uploadedName,
        mimeType: uploadedMimeType, ...contentFields(verified), checksum: uploaded.data.md5Checksum ?? null,
      },
    })
    await enqueueInTransaction(tx, { file: published, priority: UPLOAD_MEDIA_PRIORITY })
    await enqueueAutomaticInTransaction(tx, published)
    await enqueueRecoveryInTransaction(tx, { file: published, enabled: recoveryEnabled() })
    signal.throwIfAborted()
    await tx.uploadSession.update({ where: { id: sessionId }, data: { status: 'completed', completedAt: new Date() } })
    return published
  })
}
