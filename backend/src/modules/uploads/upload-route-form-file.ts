import type { Readable } from 'node:stream'
import { prisma } from '../../config/prisma.js'
import { authenticatedUser, type AuthRequest } from '../../middleware/auth.middleware.js'
import { fileDto } from '../files/file-dto.js'
import { getS3ConfigForAccount } from '../s3/s3.service.js'
import { prepareFormUpload, type FormUploadBody } from './form-upload-stream.js'
import { reserveS3Space } from './s3-multipart.js'
import { selectAccount, syncQuotaInBackground } from './upload-route-account.js'
import {
  completeGoogleUpload, completeS3Upload, cleanupUploadFailure,
  type PreparedUpload, type UploadCleanup,
} from './upload-route-form-provider.js'
import {
  ZERO_BYTES, nonEmptyOr, nonEmptyOrNull, uploadFailureDetails, validateFormMeta,
  type UploadFileInfo, type UploadMeta, type UploadRequestFailure,
} from './upload-request.js'

export type UploadContext = {
  req: AuthRequest
  maxUploadBytes: bigint
  reservedBytesByAccount: Map<string, bigint>
  s3AccountsToSync: Set<string>
  requestAbort: AbortController
  completed: Record<string, unknown>[]
  failed: (UploadRequestFailure & { fileName: string })[]
}
type UploadInput = { fileStream: Readable; info: UploadFileInfo; fileDone: Promise<void>; meta: UploadMeta | undefined }
type UploadRunState = { fileName: string; cleanup: UploadCleanup; prepared?: FormUploadBody; published: boolean }

async function handleUploadError(options: { context: UploadContext; input: UploadInput; run: UploadRunState; error: unknown }) {
  const { context, input, run, error } = options
  run.prepared?.stop()
  input.fileStream.resume()
  const failure = run.prepared?.validationError() ?? error
  if (!run.published) {
    await cleanupUploadFailure({ reservedBytesByAccount: context.reservedBytesByAccount, cleanup: run.cleanup, failure })
  }
  console.warn('[upload] file upload failed')
  context.failed.push({ fileName: run.fileName, ...uploadFailureDetails(failure) })
  await input.fileDone.catch(() => undefined)
}

async function resolveUploadDestination(options: { context: UploadContext; meta: UploadMeta; userId: string }) {
  const folderId = nonEmptyOrNull(options.meta.folderId)
  let targetAccountId: string | undefined
  if (folderId !== null) {
    const folder = await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId: options.userId, deletedAt: null } })
    if (typeof folder.connectedAccountId === 'string' && folder.connectedAccountId !== '') {
      targetAccountId = folder.connectedAccountId
    }
  }
  const account = await selectAccount({
    userId: options.userId,
    sizeBytes: options.meta.sizeBytes,
    reservedBytesByAccount: options.context.reservedBytesByAccount,
    targetAccountId,
  })
  return { folderId, account }
}

async function reserveFormUpload(options: {
  context: UploadContext
  cleanup: UploadCleanup
  userId: string
  account: NonNullable<Awaited<ReturnType<typeof selectAccount>>>
  folderId: string | null
  fileName: string
  meta: UploadMeta
}) {
  const { context, cleanup, userId, account, folderId, fileName, meta } = options
  if (account.provider !== 's3') {
    const previous = context.reservedBytesByAccount.get(account.id) ?? ZERO_BYTES
    context.reservedBytesByAccount.set(account.id, previous + meta.sizeBytes)
    cleanup.reservedAccountId = account.id
    cleanup.reservedBytes = meta.sizeBytes
  }
  const config = account.provider === 's3' ? await getS3ConfigForAccount(account.id, userId) : null
  const capped = config !== null && config.quotaBytes !== null
  const admission = { userId, expectedSha256: meta.sha256, allowDuplicate: meta.allowDuplicate }
  const session = await reserveS3Space({ accountId: account.id, quota: config?.quotaBytes ?? null, size: meta.sizeBytes, admission }, tx => tx.uploadSession.create({
    data: {
      userId, targetConnectedAccountId: account.id, folderId, fileName, mimeType: meta.mimeType,
      expectedSha256: admission.expectedSha256, sizeBytes: meta.sizeBytes,
      status: capped ? 's3_form' : 'uploading', ...(capped ? { s3UpdatedAt: new Date() } : {}),
    },
  }))
  cleanup.sessionId = session.id
  return { config, capped, sessionId: session.id }
}

async function prepareUpload(options: {
  context: UploadContext
  input: UploadInput
  meta: UploadMeta
  abort: AbortController
  run: UploadRunState
}): Promise<PreparedUpload | null> {
  const { context, input, meta, abort, run } = options
  const { fileName, cleanup } = run
  const userId = authenticatedUser(context.req).id
  const { folderId, account } = await resolveUploadDestination({ context, meta, userId })
  abort.signal.throwIfAborted()
  if (account === null) {
    input.fileStream.resume()
    context.failed.push({ fileName, code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'No connected storage account has enough space for this upload.' })
    return null
  }
  const reservation = await reserveFormUpload({ context, cleanup, userId, account, folderId, fileName, meta })
  abort.signal.throwIfAborted()
  const prepared = await prepareFormUpload({
    stream: input.fileStream, expected: meta.sizeBytes, max: context.maxUploadBytes,
    declaredMimeType: meta.mimeType, expectedSha256: meta.sha256,
  })
  run.prepared = prepared
  // WHY: googleapis does not forward media stream errors to its request; abort explicitly.
  prepared.body.once('error', error => abort.abort(error))
  if (prepared.body.errored) throw prepared.validationError() ?? prepared.body.errored
  abort.signal.throwIfAborted()
  return {
    ...reservation, userId, account, folderId, fileName, meta, prepared, fileDone: input.fileDone,
    signal: abort.signal, cleanup, s3AccountsToSync: context.s3AccountsToSync,
  }
}

async function publishUpload(options: { context: UploadContext; upload: PreparedUpload; run: UploadRunState }) {
  const { context, upload, run } = options
  if (upload.config !== null) {
    run.cleanup.refreshAfterCleanupFailure = () => { context.s3AccountsToSync.add(upload.account.id) }
    const file = await completeS3Upload({ ...upload, config: upload.config })
    run.published = true
    context.completed.push(fileDto(file))
  } else {
    run.cleanup.refreshAfterCleanupFailure = () => syncQuotaInBackground(upload.account.id)
    const file = await completeGoogleUpload(upload)
    run.published = true
    context.completed.push(fileDto(file))
    syncQuotaInBackground(upload.account.id)
  }
}

export async function uploadOne(context: UploadContext, input: UploadInput) {
  const fileName = nonEmptyOr(input.meta?.fileName, input.info.filename)
  const run: UploadRunState = { fileName, cleanup: {}, published: false }
  const abort = new AbortController()
  const onRequestAbort = () => {
    abort.abort(context.requestAbort.signal.reason)
    run.prepared?.stop()
  }
  context.requestAbort.signal.addEventListener('abort', onRequestAbort, { once: true })
  try {
    if (context.requestAbort.signal.aborted) onRequestAbort()
    abort.signal.throwIfAborted()
    input.fileStream.on('limit', () => console.warn('[upload] file stream size limit reached'))
    const validated = validateFormMeta(input.meta, context.maxUploadBytes)
    if ('failure' in validated) {
      input.fileStream.resume()
      context.failed.push({ fileName, ...validated.failure })
      return
    }
    const upload = await prepareUpload({ context, input, meta: validated.meta, abort, run })
    if (upload !== null) await publishUpload({ context, upload, run })
  } catch (error) {
    await handleUploadError({ context, input, run, error })
  } finally {
    context.requestAbort.signal.removeEventListener('abort', onRequestAbort)
  }
}
