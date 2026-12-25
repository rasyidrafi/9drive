import { chooseAccount, eligibleAccounts } from './routing-policy.js'
import { isCappedS3Account, refreshStaleQuotas } from './quota-scan-plan.js'
import { finishGoogleUpload, googleDeadline, googleLease, googleQuery, googleToken, releaseGoogleSession } from './google-session.js'
import { receiveS3Session, recoverS3Session } from './s3-session.js'
import { requestUploadCancellation } from './upload-cancellation.js'
import { UPLOAD_CANCEL_PENDING } from './upload-state.js'
import {
  getS3MultipartProgress, initS3Multipart, receiveS3MultipartPart,
  recordS3Usage, reserveS3Space, s3SpaceHolds, S3_MULTIPART_THRESHOLD,
} from './s3-multipart.js'
import { prepareFormUpload, type FormUploadBody } from './form-upload-stream.js'
import { deleteFormS3Object, uploadFormS3Object } from './form-s3-upload.js'
import Busboy from 'busboy'
import type { NextFunction, Response } from 'express'
import { Router } from 'express'
import { Readable } from 'stream'
import { finished } from 'node:stream/promises'
import { z } from 'zod'
import { google } from 'googleapis'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { uploadPublication } from './publication.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { buildS3ObjectKey, getS3ConfigForAccount, syncS3Quota } from '../s3/s3.service.js'
import { createAuditLog } from '../../utils/audit.js'
import { HttpError } from '../../utils/http-error.js'
import { enqueueInTransaction } from '../media/queue.js'
import { enqueueAutomaticInTransaction } from '../compression/queue.js'
import { fileDto } from '../files/file-dto.js'

export const uploadRouter = Router()

type UploadMeta = { fieldName: string; fileName: string; mimeType: string; sizeBytes: bigint; folderId?: string }

const batchMetaSchema = z.array(z.object({
  fieldName: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.union([z.string().regex(/^\d+$/), z.number().int().nonnegative()]).transform((value) => BigInt(value)),
  folderId: z.string().nullish().transform((value) => value ?? undefined),
}))

function syncQuotaInBackground(accountId: string) {
  void syncGoogleQuota(accountId).catch(() => console.warn('[upload] quota sync failed'))
}

async function selectAccount(userId: string, sizeBytes: bigint, reservedBytesByAccount = new Map<string, bigint>(), targetAccountId?: string | null) {
  const loadAccounts = () => prisma.connectedAccount.findMany({
    where: { userId, provider: { in: ['google_drive', 's3'] }, status: 'connected', ...(targetAccountId ? { id: targetAccountId } : {}) },
    include: { storageAccount: true, s3StorageConfig: { select: { quotaBytes: true, status: true } } },
  })

  const accounts = await loadAccounts()
  const { accounts: scanned } = await refreshStaleQuotas(accounts, {
    scan: async (account) => {
      try {
        if (account.provider === 's3') {
          await syncS3Quota(account.id)
        } else {
          await syncGoogleQuota(account.id)
        }
      } catch {
        console.warn('[upload] quota sync failed')
        await prisma.connectedAccount.update({
          where: { id: account.id },
          data: { lastError: 'Quota sync failed' }
        }).catch(() => undefined)
      }
    },
    reload: loadAccounts,
  })
  const fresh = scanned.length ? scanned : accounts
  const cappedS3Ids = fresh.filter(isCappedS3Account).map(({ id }) => id)
  const holds = cappedS3Ids.length ? await prisma.uploadSession.groupBy({
    by: ['targetConnectedAccountId'], where: { targetConnectedAccountId: { in: cappedS3Ids }, ...s3SpaceHolds() }, _sum: { sizeBytes: true },
  }) : []
  const s3Held = new Map(holds.map(row => [row.targetConnectedAccountId, row._sum.sizeBytes ?? 0n]))

  const eligible = eligibleAccounts(fresh, sizeBytes, reservedBytesByAccount, s3Held)
  if (eligible.length === 0) return null

  if (targetAccountId) {
    const target = eligible.find(e => e.account.id === targetAccountId)
    return target?.account ?? null
  }

  const policy = await prisma.uploadRoutingPolicy.upsert({ where: { userId }, create: { userId, mode: 'most_available', priorityAccountIds: [] }, update: {} })
  const selected = chooseAccount(eligible, policy)
  if (policy.mode === 'round_robin') {
    await prisma.uploadRoutingPolicy.update({ where: { userId }, data: { roundRobinCursor: policy.roundRobinCursor + 1 } })
  }
  return selected
}

export async function handleUpload(req: AuthRequest, res: Response, next: NextFunction) {
  try {
    const contentType = req.headers['content-type']
    if (!contentType?.includes('multipart/form-data')) return res.status(400).json({ code: 'UPLOAD_INVALID_CONTENT_TYPE', message: 'multipart/form-data required.' })

    // Busboy truncates at the limit, so permit one extra byte to distinguish an oversize file from an exact match.
    const maxUploadBytes = BigInt(env.MAX_UPLOAD_BYTES)
    const busboy = Busboy({ headers: req.headers, limits: { files: 25, fileSize: env.MAX_UPLOAD_BYTES + 1 } })
    const fields: { sizeBytes?: bigint; fileName?: string; mimeType?: string; folderId?: string } = {}
    let batchMeta: UploadMeta[] | null = null
    let responded = false
    let fileSeen = false
    const reservedBytesByAccount = new Map<string, bigint>()
    const s3AccountsToSync = new Set<string>()
    const completed: Array<Record<string, unknown>> = []
    const failed: Array<{ fileName: string; code: string; message: string }> = []
    const pendingUploads: Array<Promise<void>> = []
    const requestAbort = new AbortController()
    // Busboy can emit another file as soon as the previous part has been read,
    // even while its provider upload is still in flight. Keep one active file
    // per request to bound both inline buffers and provider multipart queues.
    let uploadTail = Promise.resolve()
    let uploadsFinalized: Promise<void> | undefined
    const finalizeUploads = () => uploadsFinalized ??= Promise.allSettled(pendingUploads).then(() => {
      // Refresh once per uncapped account, even when parsing ended unsuccessfully.
      for (const accountId of s3AccountsToSync) syncS3Quota(accountId).catch(() => undefined)
    })

    const fail = async (status: number, code: string, message: string) => {
      if (responded) return
      responded = true
      requestAbort.abort(new Error('Upload request rejected.'))
      req.unpipe(busboy)
      req.resume()
      busboy.destroy()
      void finalizeUploads()
      return res.status(status).json({ code, message })
    }

    const parseBatchMeta = (value: string): UploadMeta[] => batchMetaSchema.parse(JSON.parse(value))

    const metaForFile = (fieldName: string, info: { filename: string; mimeType: string }) => {
      if (batchMeta) return batchMeta.find((item) => item.fieldName === fieldName)
      const sizeBytes = fields.sizeBytes
      if (!sizeBytes) return null
      return { fieldName, sizeBytes, fileName: fields.fileName || info.filename, mimeType: fields.mimeType || info.mimeType || 'application/octet-stream', folderId: fields.folderId }
    }

    const uploadOne = async (fileStream: Readable, info: { filename: string; mimeType: string }, fileDone: Promise<void>, meta: UploadMeta | null | undefined) => {
      const fileName = meta?.fileName || info.filename
      let sessionId: string | undefined
      let reservedAccountId: string | undefined
      let provisionalFileId: string | undefined
      let cleanupProvider: (() => Promise<unknown>) | undefined
      let refreshAfterCleanupFailure: (() => void) | undefined
      let prepared: FormUploadBody | undefined
      let published = false
      const abort = new AbortController()
      const onRequestAbort = () => { abort.abort(requestAbort.signal.reason); prepared?.stop() }
      requestAbort.signal.addEventListener('abort', onRequestAbort, { once: true })
      try {
        if (requestAbort.signal.aborted) onRequestAbort()
        abort.signal.throwIfAborted()
        fileStream.on('limit', () => console.warn('[upload] file stream size limit reached'))
        if (!meta?.sizeBytes || meta.sizeBytes <= 0n) {
          fileStream.resume()
          failed.push({ fileName, code: 'UPLOAD_SIZE_REQUIRED', message: 'sizeBytes field must be sent before file field.' })
          return
        }
        if (meta.sizeBytes > maxUploadBytes) {
          fileStream.resume()
          failed.push({ fileName, code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' })
          return
        }

        const folderId = meta.folderId || null
        let targetAccountId: string | undefined = undefined
        if (folderId) {
          const folderRecord = await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId: req.user!.id, deletedAt: null } })
          if (folderRecord.connectedAccountId) {
            targetAccountId = folderRecord.connectedAccountId
          }
        }

        const account = await selectAccount(req.user!.id, meta.sizeBytes, reservedBytesByAccount, targetAccountId)
        abort.signal.throwIfAborted()
        if (!account) {
          fileStream.resume()
          failed.push({ fileName, code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'No connected storage account has enough space for this upload.' })
          return
        }
        if (account.provider !== 's3') {
          reservedBytesByAccount.set(account.id, (reservedBytesByAccount.get(account.id) ?? 0n) + meta.sizeBytes)
          reservedAccountId = account.id
        }
        const config = account.provider === 's3' ? await getS3ConfigForAccount(account.id, req.user!.id) : null
        const capped = config !== null && config.quotaBytes !== null
        const session = await reserveS3Space(account.id, config?.quotaBytes ?? null, meta.sizeBytes, tx => tx.uploadSession.create({ data: {
          userId: req.user!.id, targetConnectedAccountId: account.id, folderId, fileName, mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes, status: capped ? 's3_form' : 'uploading', ...(capped ? { s3UpdatedAt: new Date() } : {}),
        } }))
        sessionId = session.id
        abort.signal.throwIfAborted()
        prepared = await prepareFormUpload(fileStream, meta.sizeBytes, maxUploadBytes, meta.mimeType)
        // googleapis pipes its media stream through intermediates without
        // forwarding stream errors. Abort its HTTP request explicitly.
        prepared.body.once('error', error => abort.abort(error))
        if (prepared.body.errored) throw prepared.validationError() ?? prepared.body.errored
        abort.signal.throwIfAborted()
        const { mimeType, captureFields } = prepared
        let providerFileId = ''
        let uploadedName = fileName
        let uploadedMimeType = mimeType
        if (config) {
          refreshAfterCleanupFailure = () => { s3AccountsToSync.add(account.id) }
          const provisionalFile = await prisma.file.create({
            data: { ...captureFields, userId: req.user!.id, connectedAccountId: account.id, folderId, provider: 's3', providerFileId: 'pending', name: fileName, mimeType, sizeBytes: meta.sizeBytes, status: 'uploading' },
          })
          provisionalFileId = provisionalFile.id
          providerFileId = buildS3ObjectKey(config, req.user!.id, provisionalFile.id, fileName)
          cleanupProvider = () => deleteFormS3Object(config, providerFileId)
          await uploadFormS3Object(config, providerFileId, prepared.body, mimeType, meta.sizeBytes, abort.signal)
          prepared.assertValidated()
          await fileDone
          abort.signal.throwIfAborted()
          const file = await prisma.$transaction(async tx => {
            abort.signal.throwIfAborted()
            if (capped) await recordS3Usage(tx, account.id, config.quotaBytes, meta.sizeBytes)
            const file = await tx.file.update({ where: { id: provisionalFile.id }, data: { providerFileId, status: 'active', ...await uploadPublication(tx) } })
            await enqueueInTransaction(tx, file, 50)
            await enqueueAutomaticInTransaction(tx, file)
            abort.signal.throwIfAborted()
            await tx.uploadSession.update({ where: { id: session.id }, data: { status: 'completed', completedAt: new Date() } })
            return file
          })
          published = true
          if (capped) syncS3Quota(account.id).catch(() => undefined)
          else s3AccountsToSync.add(account.id)
          completed.push(fileDto(file))
        } else {
          refreshAfterCleanupFailure = () => syncQuotaInBackground(account.id)
          const auth = await getAuthedGoogleClient(account)
          const drive = google.drive({ version: 'v3', auth })
          const appFolderId = await ensureGoogleAppFolder(account)
          let targetParentId = appFolderId
          if (folderId) {
            const folderRecord = await prisma.folder.findFirst({ where: { id: folderId, userId: req.user!.id } })
            if (folderRecord?.providerFolderId) {
              targetParentId = folderRecord.providerFolderId
            }
          }
          const uploaded = await drive.files.create({
            requestBody: { name: fileName, parents: [targetParentId] },
            media: { mimeType, body: prepared.body },
            fields: 'id,name,mimeType,size,md5Checksum',
          }, { signal: abort.signal })
          providerFileId = uploaded.data.id ?? ''
          if (providerFileId) cleanupProvider = () => drive.files.delete({ fileId: providerFileId })
          prepared.assertValidated()
          await fileDone
          abort.signal.throwIfAborted()
          uploadedName = uploaded.data.name ?? fileName
          uploadedMimeType = uploaded.data.mimeType ?? mimeType
          const file = await prisma.$transaction(async tx => {
            abort.signal.throwIfAborted()
            const published = await tx.file.create({ data: {
              ...captureFields, ...await uploadPublication(tx), userId: req.user!.id, connectedAccountId: account.id,
              folderId, localPlacement: true, provider: 'google_drive', providerFileId, name: uploadedName, mimeType: uploadedMimeType, sizeBytes: meta.sizeBytes, checksum: uploaded.data.md5Checksum ?? null,
            } })
            await enqueueInTransaction(tx, published, 50)
            await enqueueAutomaticInTransaction(tx, published)
            abort.signal.throwIfAborted()
            await tx.uploadSession.update({ where: { id: session.id }, data: { status: 'completed', completedAt: new Date() } })
            return published
          })
          published = true
          completed.push(fileDto(file))
          syncQuotaInBackground(account.id)
        }
      } catch (error) {
        prepared?.stop()
        fileStream.resume()
        const failure = prepared?.validationError() ?? error
        if (!published && cleanupProvider) await cleanupProvider().catch(() => {
          console.warn('[upload] provider cleanup failed')
          refreshAfterCleanupFailure?.()
        })
        if (!published && provisionalFileId) await prisma.file.deleteMany({ where: { id: provisionalFileId, status: 'uploading' } }).catch(() => undefined)
        if (!published && reservedAccountId && meta) reservedBytesByAccount.set(reservedAccountId, (reservedBytesByAccount.get(reservedAccountId) ?? 0n) - meta.sizeBytes)
        if (sessionId && !published) await prisma.uploadSession.updateMany({ where: { id: sessionId, status: { in: ['s3_form', 'uploading'] } }, data: { status: 'failed', errorMessage: failure instanceof Error ? failure.message : 'Upload failed' } }).catch(() => undefined)
        console.warn('[upload] file upload failed')
        failed.push({ fileName, code: failure instanceof HttpError ? failure.code : 'UPLOAD_FAILED', message: failure instanceof Error ? failure.message : 'Upload failed' })
        await fileDone.catch(() => undefined)
      } finally {
        requestAbort.signal.removeEventListener('abort', onRequestAbort)
      }
    }

    busboy.on('field', (name, value) => {
      // Listeners run outside this function's try/catch, so an uncaught throw here stops the process.
      try {
        if (name === 'sizeBytes') fields.sizeBytes = BigInt(value)
        if (name === 'fileName') fields.fileName = value
        if (name === 'mimeType') fields.mimeType = value
        if (name === 'folderId') fields.folderId = value
        if (name === 'filesMeta') batchMeta = parseBatchMeta(value)
      } catch {
        void fail(400, 'UPLOAD_INVALID_METADATA', 'Upload metadata is invalid.')
      }
    })

    busboy.on('file', (name, fileStream, info) => {
      fileSeen = true
      const fileDone = finished(fileStream, { cleanup: true })
      // A parser error can arrive while account selection is still pending.
      void fileDone.catch(() => undefined)
      if (responded) {
        fileStream.resume()
        return
      }
      const meta = metaForFile(name, info)
      const task = uploadTail.then(() => uploadOne(fileStream, info, fileDone, meta))
      uploadTail = task
      pendingUploads.push(task)
    })

    busboy.on('error', (error) => {
      console.warn('[upload] multipart parser failed')
      void finalizeUploads()
      if (!responded) {
        responded = true
        next(error)
      }
    })

    busboy.on('finish', () => {
      if (!responded && !fileSeen) return fail(400, 'UPLOAD_FILE_REQUIRED', 'file field required.')
      finalizeUploads().then(() => {
        if (responded) return
        responded = true
        if (completed.length === 0) return res.status(400).json({ code: failed[0]?.code ?? 'UPLOAD_FAILED', message: failed[0]?.message ?? 'Upload failed', failed })
        if (!batchMeta && completed.length === 1 && failed.length === 0) return res.status(201).json({ file: completed[0] })
        return res.status(201).json({ files: completed, failed })
      }).catch(next)
    })

    req.once('close', () => {
      if (!req.complete) {
        responded = true
        requestAbort.abort(new Error('Upload request aborted.'))
        if (!busboy.destroyed) busboy.destroy(new Error('Upload request aborted.'))
      }
    })
    res.once?.('close', () => {
      if (!res.writableFinished) {
        responded = true
        requestAbort.abort(new Error('Upload response closed.'))
        req.unpipe(busboy)
        req.resume()
        if (!busboy.destroyed) busboy.destroy(new Error('Upload response closed.'))
      }
    })
    req.pipe(busboy)
  } catch (error) {
    return next(error)
  }
}

uploadRouter.post('/', requireAuth, handleUpload)

// Resumable upload endpoints

// 1. Initialize resumable session
uploadRouter.post('/resumable/init', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({
      fileName: z.string().min(1).max(255),
      mimeType: z.string().min(1).max(191).regex(/^[^\r\n]+$/),
      sizeBytes: z.string().regex(/^\d+$/),
      folderId: z.string().nullable().optional(),
      targetAccountId: z.string().nullable().optional()
    }).parse(req.body)

    const sizeBytes = BigInt(body.sizeBytes)
    if (sizeBytes <= 0n) return res.status(400).json({ code: 'UPLOAD_SIZE_REQUIRED', message: 'Valid sizeBytes required.' })
    if (sizeBytes > BigInt(env.MAX_UPLOAD_BYTES)) return res.status(400).json({ code: 'UPLOAD_TOO_LARGE', message: 'File exceeds max upload size.' })

    const folderId = body.folderId || null
    const folder = folderId ? await prisma.folder.findFirstOrThrow({
      where: { id: folderId, userId: req.user!.id, deletedAt: null },
      select: { connectedAccountId: true, providerFolderId: true },
    }) : null
    const targetAccountId = folder?.connectedAccountId || body.targetAccountId

    const account = await selectAccount(req.user!.id, sizeBytes, undefined, targetAccountId)
    if (!account) return res.status(400).json({ code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'No connected storage account has enough space.' })

    if (account.provider !== 'google_drive') {
      if (sizeBytes > S3_MULTIPART_THRESHOLD) {
        const session = await initS3Multipart({ userId: req.user!.id, folderId, fileName: body.fileName, mimeType: body.mimeType, sizeBytes }, account.id)
        return res.status(201).json(session)
      }
      const session = await prisma.uploadSession.create({
        data: {
          userId: req.user!.id,
          targetConnectedAccountId: account.id,
          folderId,
          fileName: body.fileName,
          mimeType: body.mimeType,
          sizeBytes,
          status: 's3_ready'
        }
      })
      return res.status(201).json({ sessionId: session.id, provider: account.provider, offset: 0 })
    }

    const auth = await getAuthedGoogleClient(account)
    const targetParentId = await ensureGoogleAppFolder(account, folder?.providerFolderId)

    // Initiate Google Drive Resumable Session
    const headers = new Headers()
    const token = await auth.getAccessToken()
    headers.set('Authorization', `Bearer ${token.token}`)
    headers.set('Content-Type', 'application/json')
    headers.set('X-Upload-Content-Type', body.mimeType)
    headers.set('X-Upload-Content-Length', sizeBytes.toString())

    const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,md5Checksum', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: body.fileName,
        parents: [targetParentId]
      })
    })

    if (!initRes.ok) {
      const errText = await initRes.text()
      throw new Error(`Google API Init Error: ${errText}`)
    }

    const sessionUri = initRes.headers.get('location')
    if (!sessionUri) throw new Error('Google API did not return Location header.')

    const session = await prisma.uploadSession.create({
      data: {
        userId: req.user!.id,
        targetConnectedAccountId: account.id,
        folderId,
        fileName: body.fileName,
        mimeType: body.mimeType,
        sizeBytes,
        status: 'uploading',
        googleSessionUri: sessionUri
      }
    })

    return res.status(201).json({ sessionId: session.id, provider: 'google_drive', offset: 0 })
  } catch (error) {
    return next(error)
  }
})

const uploadBusy = () => new HttpError(409, 'UPLOAD_SESSION_BUSY', 'This upload is busy. Retry or query status.')
const sendCancelPending = (res: Response, retryAfter = 30) => res.set('Retry-After', String(retryAfter)).status(409).json({
  code: UPLOAD_CANCEL_PENDING, message: 'Cancellation is pending provider confirmation.',
})

// Stop incomplete bodies promptly. Once all bytes arrived, let storage settle
// independently of whether the browser is still listening for the response.
function requestDisconnectSignal(req: AuthRequest, res: Response) {
  const controller = new AbortController()
  const aborted = () => { if (!req.complete) controller.abort() }
  const requestClosed = () => { if (!req.complete) aborted() }
  const responseClosed = () => { if (!res.writableEnded && !req.complete) aborted() }
  req.once('aborted', aborted)
  req.once('close', requestClosed)
  res.once('close', responseClosed)
  if ((req.destroyed || res.destroyed) && !req.complete) aborted()
  return { signal: controller.signal, cleanup: () => {
    req.off('aborted', aborted)
    req.off('close', requestClosed)
    res.off('close', responseClosed)
  } }
}

// 2. Query/Resume resumable status
uploadRouter.get('/resumable/status/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    if (session.status === 'completed') {
      return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    }
    if (session.cancelRequestedAt) return sendCancelPending(res)
    if (session.s3PartSize != null) {
      return getS3MultipartProgress(session).then(result => res.json(result)).catch(next)
    }

    if (!session.googleSessionUri) {
      if (session.status === 's3_sending') {
        const status = await recoverS3Session(session, false)
        return res.json({ status, offset: status === 'completed' ? String(session.sizeBytes) : '0' })
      }
      return res.json({ status: 'uploading', offset: '0' })
    }
    const locked = await googleLease(session)
    if (locked === 'completed') return res.json({ status: 'completed', offset: String(session.sizeBytes) })
    if (locked === 'canceled') return res.json({ status: 'failed', offset: '0' })
    let finished = false
    try {
      const { account, authorization } = await googleToken(locked)
      const queryRes = await googleQuery(locked, authorization, googleDeadline(locked))
      if (queryRes.status === 308) {
        const range = queryRes.headers.get('range')?.match(/^bytes=0-(\d+)$/i)
        return res.json({ status: 'uploading', offset: range ? String(BigInt(range[1]) + 1n) : '0' })
      }
      if (queryRes.ok) {
        await finishGoogleUpload(locked, account.id, queryRes)
        finished = true
        return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
      }
      if ([404, 410, 499].includes(queryRes.status)) return res.json({ status: 'failed', offset: '0' })
      throw new HttpError(502, 'UPLOAD_STATUS_FAILED', 'Could not query the storage provider.')
    } finally {
      if (!finished) await releaseGoogleSession(locked).catch(() => undefined)
    }
  } catch (error) {
    return next(error)
  }
})

// 3. Upload chunk
uploadRouter.put('/resumable/chunk/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    const rangeHeader = req.headers['content-range']
    if (!rangeHeader || typeof rangeHeader !== 'string') {
      return res.status(400).json({ code: 'MISSING_CONTENT_RANGE', message: 'Content-Range header is required.' })
    }

    // Parse Content-Range, e.g. bytes 0-5242879/10485760
    const match = rangeHeader.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/)
    if (!match) return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'Invalid Content-Range format.' })

    const startByte = BigInt(match[1])
    const endByte = BigInt(match[2])
    const totalBytes = BigInt(match[3])

    if (totalBytes !== session.sizeBytes || startByte > endByte || endByte >= totalBytes) {
      return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'Range does not match the upload session.' })
    }
    if (session.status === 'completed') {
      req.resume()
      return res.json({ status: 'completed', offset: String(totalBytes) })
    }
    if (session.cancelRequestedAt) { req.resume(); return sendCancelPending(res) }
    if (!session.targetConnectedAccountId) return res.status(409).json({ code: 'ACCOUNT_DISCONNECTED', message: 'Storage was disconnected.' })
    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id, status: 'connected' }
    })
    if (account.provider === 's3') {
      const disconnect = requestDisconnectSignal(req, res)
      try {
        if (session.s3PartSize != null) {
          const result = await receiveS3MultipartPart(req, session, startByte, endByte, disconnect.signal)
          if (result.code) return res.status(409).json({ ...result, message: result.code === 'UPLOAD_SESSION_BUSY' ? 'This upload is busy. Retry or query status.' : 'Retry from the supplied upload offset.' })
          return res.json(result)
        }
        if (startByte !== 0n || endByte + 1n !== totalBytes) {
          return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'S3 requires a complete file in one request.' })
        }
        const file = await receiveS3Session(req, session, account.id, disconnect.signal)
        return res.status(201).json({ status: 'completed', file: fileDto(file) })
      } finally {
        disconnect.cleanup()
        req.resume()
      }
    }
    if (!session.googleSessionUri) return res.status(400).json({ code: 'INVALID_UPLOAD_SESSION', message: 'Upload session unavailable.' })
    const locked = await googleLease(session)
    if (locked === 'completed') { req.resume(); return res.json({ status: 'completed', offset: String(totalBytes) }) }
    if (locked === 'canceled') { req.resume(); throw new HttpError(409, 'UPLOAD_SESSION_CLOSED', 'Upload session is closed.') }
    const disconnect = requestDisconnectSignal(req, res)
    let releaseLease = true
    try {
      const auth = await getAuthedGoogleClient(account)
      const token = await auth.getAccessToken()
      const interrupt = new AbortController()
      const signal = AbortSignal.any([googleDeadline(locked), disconnect.signal, interrupt.signal])
      if (signal.aborted) throw uploadBusy()
      // After dispatch, an interrupted connection is ambiguous: Google may
      // still commit. Keep the fence until status can safely reconcile it.
      releaseLease = false
      const bodyDone = finished(req, { cleanup: true, signal })
      const [putRes] = await Promise.all([fetch(locked.googleSessionUri!, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token.token}`, 'Content-Range': rangeHeader, 'Content-Length': (endByte - startByte + 1n).toString() },
        body: req as any, duplex: 'half', signal,
      } as any), bodyDone]).catch(error => { interrupt.abort(); throw error })
      if (putRes.status === 308) {
        releaseLease = true
        const acknowledged = putRes.headers.get('range')?.match(/^bytes=0-(\d+)$/i)
        return res.json({ status: 'uploading', offset: acknowledged ? String(BigInt(acknowledged[1]) + 1n) : '0' })
      }
      if (putRes.ok) {
        try {
          const existingFile = await finishGoogleUpload(locked, account.id, putRes)
          return res.status(201).json({ status: 'completed', file: fileDto(existingFile) })
        } catch (error) {
          // A complete provider response has settled, even if metadata parsing
          // or publication failed; status can safely reconcile it now.
          releaseLease = true
          throw error
        }
      }
      // Timeouts, throttling and server failures can follow an accepted write.
      releaseLease = putRes.status < 500 && ![408, 429].includes(putRes.status)
      return res.status(putRes.status).json({ code: 'UPLOAD_FAILED', message: 'Storage provider rejected the upload chunk.' })
    } finally {
      disconnect.cleanup()
      req.resume()
      if (releaseLease) await releaseGoogleSession(locked).catch(() => undefined)
    }
  } catch (error) {
    return next(error)
  }
})

uploadRouter.delete('/resumable/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirst({ where: { id: String(req.params.id), userId: req.user!.id } })
    if (!session) return res.json({ status: 'canceled' })
    const result = await requestUploadCancellation(session)
    if (result.status === 'pending') return sendCancelPending(res, result.retryAfter)
    return res.json(result)
  } catch (error) {
    return next(error)
  }
})
