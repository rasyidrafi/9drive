import { commitGoogleSession } from './google-session.js'
import type { UploadSession } from '@prisma/client'
import { receiveS3Session } from './s3-session.js'
import {
  abortS3Multipart, getS3MultipartProgress, initS3Multipart, receiveS3MultipartPart,
  recordS3Usage, reserveS3Space, s3SpaceHolds, S3_MULTIPART_THRESHOLD,
} from './s3-multipart.js'
import { uploadCaptureFields, uploadMimeType } from './upload-media.js'
import Busboy from 'busboy'
import type { NextFunction, Response } from 'express'
import { Router } from 'express'
import { Readable } from 'stream'
import { finished } from 'node:stream/promises'
import { z } from 'zod'
import { google } from 'googleapis'
import { env } from '../../config/env.js'
import { prisma } from '../../config/prisma.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { ensureGoogleAppFolder, getAuthedGoogleClient, syncGoogleQuota } from '../google/google.service.js'
import { buildS3ObjectKey, getS3ConfigForAccount, syncS3Quota, uploadS3Object } from '../s3/s3.service.js'
import { createAuditLog } from '../../utils/audit.js'
import { HttpError } from '../../utils/http-error.js'

export const uploadRouter = Router()

type UploadMeta = { fieldName: string; fileName: string; mimeType: string; sizeBytes: bigint; folderId?: string }
type RoutingMode = 'most_available' | 'round_robin' | 'priority'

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

function normalizePriorityAccountIds(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function byPriority<T extends { account: { id: string; createdAt: Date } }>(items: T[], priorityAccountIds: string[]) {
  const order = new Map(priorityAccountIds.map((id, index) => [id, index]))
  return [...items].sort((a, b) => {
    const aOrder = order.get(a.account.id)
    const bOrder = order.get(b.account.id)
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder
    if (aOrder !== undefined) return -1
    if (bOrder !== undefined) return 1
    return a.account.createdAt.getTime() - b.account.createdAt.getTime()
  })
}

async function selectAccount(userId: string, sizeBytes: bigint, reservedBytesByAccount = new Map<string, bigint>(), targetAccountId?: string | null) {
  const loadAccounts = () => prisma.connectedAccount.findMany({
    where: { userId, provider: { in: ['google_drive', 's3'] }, status: 'connected', ...(targetAccountId ? { id: targetAccountId } : {}) },
    include: { storageAccount: true, s3StorageConfig: { select: { quotaBytes: true, status: true } } },
  })

  const accounts = await loadAccounts()
  const staleBefore = Date.now() - 5 * 60_000
  const stale = accounts.filter(({ provider, storageAccount, s3StorageConfig }) => {
    if (provider === 's3') {
      // Uncapped S3 buckets don't need a LIST to decide whether an upload fits.
      if (s3StorageConfig?.status !== 'active' || s3StorageConfig.quotaBytes === null) return false
      if (storageAccount?.totalBytes !== s3StorageConfig.quotaBytes || storageAccount.availableBytes === null) return true
    }
    return !storageAccount?.lastSyncedAt || storageAccount.lastSyncedAt.getTime() < staleBefore
  })
  await Promise.allSettled(stale.map(async (account) => {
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
  }))

  const fresh = stale.length ? await loadAccounts() : accounts
  const cappedS3Ids = fresh.filter(({ provider, s3StorageConfig }) =>
    provider === 's3' && s3StorageConfig?.status === 'active' && s3StorageConfig.quotaBytes !== null,
  ).map(({ id }) => id)
  const holds = cappedS3Ids.length ? await prisma.uploadSession.groupBy({
    by: ['targetConnectedAccountId'], where: { targetConnectedAccountId: { in: cappedS3Ids }, ...s3SpaceHolds() }, _sum: { sizeBytes: true },
  }) : []
  const s3Held = new Map(holds.map(row => [row.targetConnectedAccountId, row._sum.sizeBytes ?? 0n]))

  const eligible = fresh
    .flatMap((account) => {
      const { provider, storageAccount, s3StorageConfig } = account
      let bytes = storageAccount?.availableBytes ?? null
      if (provider === 's3') {
        if (s3StorageConfig?.status !== 'active') return []
        if (s3StorageConfig.quotaBytes === null) bytes = null
        // A failed scan must not make a newly capped bucket look unbounded.
        else if (storageAccount?.totalBytes !== s3StorageConfig.quotaBytes || bytes === null) return []
      }
      const availableBytes = bytes === null ? null : bytes - (reservedBytesByAccount.get(account.id) ?? 0n) - (s3Held.get(account.id) ?? 0n)
      return availableBytes === null || availableBytes >= sizeBytes ? [{ account, availableBytes }] : []
    })

  if (eligible.length === 0) return null

  if (targetAccountId) {
    const target = eligible.find(e => e.account.id === targetAccountId)
    return target?.account ?? null
  }

  const policy = await prisma.uploadRoutingPolicy.upsert({ where: { userId }, create: { userId, mode: 'most_available', priorityAccountIds: [] }, update: {} })
  const mode = (['most_available', 'round_robin', 'priority'].includes(policy.mode) ? policy.mode : 'most_available') as RoutingMode
  const priorityAccountIds = normalizePriorityAccountIds(policy.priorityAccountIds)

  if (mode === 'priority') return byPriority(eligible, priorityAccountIds)[0]?.account ?? null

  if (mode === 'round_robin') {
    const ordered = byPriority(eligible, priorityAccountIds)
    const selected = ordered[policy.roundRobinCursor % ordered.length]?.account ?? ordered[0]?.account ?? null
    await prisma.uploadRoutingPolicy.update({ where: { userId }, data: { roundRobinCursor: policy.roundRobinCursor + 1 } })
    return selected
  }

  return eligible
    .sort((a, b) => {
      if (a.availableBytes === null && b.availableBytes === null) return a.account.provider === 's3' ? -1 : 1
      if (a.availableBytes === null) return a.account.provider === 's3' ? -1 : 1
      if (b.availableBytes === null) return b.account.provider === 's3' ? 1 : -1
      return Number(b.availableBytes - a.availableBytes)
    })[0]?.account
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
    let uploadsFinalized: Promise<void> | undefined
    const finalizeUploads = () => uploadsFinalized ??= Promise.allSettled(pendingUploads).then(() => {
      // Refresh once per uncapped account, even when parsing ended unsuccessfully.
      for (const accountId of s3AccountsToSync) syncS3Quota(accountId).catch(() => undefined)
    })

    const fail = async (status: number, code: string, message: string) => {
      if (responded) return
      responded = true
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

    const uploadOne = async (fieldName: string, fileStream: Readable, info: { filename: string; mimeType: string }, fileDone: Promise<void>) => {
      const meta = metaForFile(fieldName, info)
      const fileName = meta?.fileName || info.filename
      let s3FormHoldId: string | undefined
      try {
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
        if (!account) {
          fileStream.resume()
          failed.push({ fileName, code: 'NO_ACCOUNT_WITH_ENOUGH_SPACE', message: 'No connected storage account has enough space for this upload.' })
          return
        }
        if (account.provider !== 's3') reservedBytesByAccount.set(account.id, (reservedBytesByAccount.get(account.id) ?? 0n) + meta.sizeBytes)
        const config = account.provider === 's3' ? await getS3ConfigForAccount(account.id, req.user!.id) : null
        const capped = config !== null && config.quotaBytes !== null
        const session = await reserveS3Space(account.id, config?.quotaBytes ?? null, meta.sizeBytes, tx => tx.uploadSession.create({ data: {
          userId: req.user!.id, targetConnectedAccountId: account.id, folderId, fileName, mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes, status: capped ? 's3_form' : 'uploading', ...(capped ? { s3UpdatedAt: new Date() } : {}),
        } }))
        if (capped) s3FormHoldId = session.id
        const chunks: Buffer[] = []
        fileStream.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        try {
          await fileDone
        } catch (error) {
          if (account.provider !== 's3') reservedBytesByAccount.set(account.id, (reservedBytesByAccount.get(account.id) ?? 0n) - meta.sizeBytes)
          throw error
        }
        const fileBuffer = Buffer.concat(chunks)
        const streamedBytes = BigInt(fileBuffer.length)
        if (streamedBytes !== meta.sizeBytes) {
          if (account.provider !== 's3') reservedBytesByAccount.set(account.id, (reservedBytesByAccount.get(account.id) ?? 0n) - meta.sizeBytes)
          const tooLarge = streamedBytes > maxUploadBytes
          const code = tooLarge ? 'UPLOAD_TOO_LARGE' : 'UPLOAD_SIZE_MISMATCH'
          const message = tooLarge ? 'File exceeds max upload size.' : 'Streamed byte count did not match declared size.'
          await prisma.uploadSession.update({ where: { id: session.id }, data: { status: 'failed', errorMessage: message } })
          failed.push({ fileName, code, message })
          return
        }

        const mimeType = uploadMimeType(meta.mimeType, fileBuffer)
        const captureFields = await uploadCaptureFields(mimeType, fileBuffer)
        let providerFileId = ''
        let uploadedName = fileName
        let uploadedMimeType = mimeType
        if (config) {
          const provisionalFile = await prisma.file.create({
            data: { ...captureFields, userId: req.user!.id, connectedAccountId: account.id, folderId, provider: 's3', providerFileId: 'pending', name: fileName, mimeType, sizeBytes: meta.sizeBytes, status: 'uploading' },
          })
          providerFileId = buildS3ObjectKey(config, req.user!.id, provisionalFile.id, fileName)
          await uploadS3Object(config, providerFileId, Readable.from(fileBuffer), mimeType)
          const promote = (tx: Pick<typeof prisma, 'file'>) => tx.file.update({ where: { id: provisionalFile.id }, data: { providerFileId, status: 'active' } })
          if (capped) {
            await prisma.$transaction(async tx => {
              await recordS3Usage(tx, account.id, config.quotaBytes, meta.sizeBytes)
              await promote(tx)
              await tx.uploadSession.update({ where: { id: session.id }, data: { status: 'completed', completedAt: new Date() } })
            })
            syncS3Quota(account.id).catch(() => undefined)
          } else {
            await promote(prisma)
            s3AccountsToSync.add(account.id)
          }
          completed.push({ ...provisionalFile, providerFileId, status: 'active', sizeBytes: provisionalFile.sizeBytes.toString() })
        } else {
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
            media: { mimeType, body: Readable.from(fileBuffer) },
            fields: 'id,name,mimeType,size',
          })
          providerFileId = uploaded.data.id ?? ''
          uploadedName = uploaded.data.name ?? fileName
          uploadedMimeType = uploaded.data.mimeType ?? mimeType
        }

        const file = account.provider === 's3' ? null : await prisma.file.create({ data: { ...captureFields, userId: req.user!.id, connectedAccountId: account.id, folderId, provider: 'google_drive', providerFileId, name: uploadedName, mimeType: uploadedMimeType, sizeBytes: meta.sizeBytes } })
        if (file) {
          completed.push({ ...file, sizeBytes: file.sizeBytes.toString() })
        }
        if (!capped) await prisma.uploadSession.update({ where: { id: session.id }, data: { status: 'completed', completedAt: new Date() } })
        if (account.provider !== 's3') syncQuotaInBackground(account.id)
      } catch (error) {
        fileStream.resume()
        if (s3FormHoldId) await prisma.uploadSession.updateMany({ where: { id: s3FormHoldId, status: 's3_form' }, data: { status: 'failed' } }).catch(() => undefined)
        console.warn('[upload] file upload failed')
        failed.push({ fileName, code: error instanceof HttpError ? error.code : 'UPLOAD_FAILED', message: error instanceof Error ? error.message : 'Upload failed' })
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
      pendingUploads.push(uploadOne(name, fileStream, info, fileDone))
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
      if (!req.complete && !busboy.destroyed) {
        responded = true
        busboy.destroy(new Error('Upload request aborted.'))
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
    let targetAccountId = body.targetAccountId
    if (folderId) {
      const folderRecord = await prisma.folder.findFirstOrThrow({ where: { id: folderId, userId: req.user!.id, deletedAt: null } })
      if (folderRecord.connectedAccountId) {
        targetAccountId = folderRecord.connectedAccountId
      }
    }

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
    const appFolderId = await ensureGoogleAppFolder(account)
    let targetParentId = appFolderId
    if (folderId) {
      const folderRecord = await prisma.folder.findFirst({ where: { id: folderId, userId: req.user!.id } })
      if (folderRecord?.providerFolderId) {
        targetParentId = folderRecord.providerFolderId
      }
    }

    // Initiate Google Drive Resumable Session
    const headers = new Headers()
    const token = await auth.getAccessToken()
    headers.set('Authorization', `Bearer ${token.token}`)
    headers.set('Content-Type', 'application/json')
    headers.set('X-Upload-Content-Type', body.mimeType)
    headers.set('X-Upload-Content-Length', sizeBytes.toString())

    const initRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable', {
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

async function finishGoogleUpload(session: UploadSession, accountId: string, response: globalThis.Response) {
  const { file, first } = await commitGoogleSession(session, accountId, response)
  if (first) {
    syncQuotaInBackground(accountId)
    await createAuditLog(session.userId, 'UPLOAD_FILE', 'file', file.id, { name: file.name, size: file.sizeBytes.toString() })
  }
  return file
}

// 2. Query/Resume resumable status
uploadRouter.get('/resumable/status/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirstOrThrow({
      where: { id: String(req.params.id), userId: req.user!.id }
    })

    if (session.s3PartSize != null) {
      return getS3MultipartProgress(session).then(result => res.json(result)).catch(next)
    }

    if (session.status === 'completed') {
      return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    }

    if (!session.googleSessionUri || !session.targetConnectedAccountId) {
      return res.json({ status: 'uploading', offset: '0' })
    }

    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id }
    })
    const auth = await getAuthedGoogleClient(account)
    const token = await auth.getAccessToken()

    // Query Google Drive for uploaded offset
    const queryHeaders = new Headers()
    queryHeaders.set('Authorization', `Bearer ${token.token}`)
    queryHeaders.set('Content-Range', `bytes */${session.sizeBytes}`)

    const queryRes = await fetch(session.googleSessionUri, {
      method: 'PUT',
      headers: queryHeaders
    })

    if (queryRes.status === 308) {
      const range = queryRes.headers.get('range')
      if (range) {
        // e.g. bytes=0-1048575
        const parts = range.split('-')
        const lastByte = BigInt(parts[1])
        return res.json({ status: 'uploading', offset: (lastByte + 1n).toString() })
      }
    } else if (queryRes.ok) {
      await finishGoogleUpload(session, account.id, queryRes)
      return res.json({ status: 'completed', offset: session.sizeBytes.toString() })
    }

    return res.json({ status: 'uploading', offset: '0' })
  } catch (error) {
    return res.json({ status: 'failed', offset: '0' })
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
      if (session.s3PartSize != null) req.resume()
      return res.json({ status: 'completed', offset: String(totalBytes) })
    }
    if (!session.targetConnectedAccountId) return res.status(409).json({ code: 'ACCOUNT_DISCONNECTED', message: 'Storage was disconnected.' })
    const account = await prisma.connectedAccount.findFirstOrThrow({
      where: { id: session.targetConnectedAccountId, userId: req.user!.id, status: 'connected' }
    })
    if (account.provider === 's3') {
      if (session.s3PartSize != null) {
        try {
          const result = await receiveS3MultipartPart(req, session, startByte, endByte)
          if (result.code) return res.status(409).json({ ...result, message: result.code === 'UPLOAD_SESSION_BUSY' ? 'This upload is busy. Retry or query status.' : 'Retry from the supplied upload offset.' })
          return res.json(result)
        } finally {
          // A replay or a rejected part may not have consumed any of the body.
          req.resume()
        }
      }
      if (startByte !== 0n || endByte + 1n !== totalBytes) {
        return res.status(400).json({ code: 'INVALID_CONTENT_RANGE', message: 'S3 requires a complete file in one request.' })
      }
      const file = await receiveS3Session(req, session, account.id)
      await createAuditLog(req.user!.id, 'UPLOAD_FILE', 'file', file.id, { name: file.name, size: file.sizeBytes.toString() })
      return res.status(201).json({ status: 'completed', file: { ...file, sizeBytes: String(file.sizeBytes) } })
    }
    if (!session.googleSessionUri) return res.status(400).json({ code: 'INVALID_UPLOAD_SESSION', message: 'Upload session unavailable.' })
    const auth = await getAuthedGoogleClient(account)
    const token = await auth.getAccessToken()

    // Stream chunk body from client to Google Drive resumable URI
    const putHeaders = new Headers()
    putHeaders.set('Authorization', `Bearer ${token.token}`)
    putHeaders.set('Content-Range', rangeHeader)
    putHeaders.set('Content-Length', (endByte - startByte + 1n).toString())

    const putRes = await fetch(session.googleSessionUri, {
      method: 'PUT',
      headers: putHeaders,
      body: req as any,
      duplex: 'half'
    } as any)

    if (putRes.status === 308) {
      const acknowledged = putRes.headers.get('range')?.match(/^bytes=0-(\d+)$/i)
      return res.json({ status: 'uploading', offset: acknowledged ? String(BigInt(acknowledged[1]) + 1n) : '0' })
    }

    if (putRes.ok) {
      const existingFile = await finishGoogleUpload(session, account.id, putRes)
      return res.status(201).json({ status: 'completed', file: { ...existingFile, sizeBytes: existingFile.sizeBytes.toString() } })
    }

    const errorMsg = await putRes.text()
    await prisma.uploadSession.update({
      where: { id: session.id },
      data: { status: 'failed', errorMessage: errorMsg }
    })

    return res.status(putRes.status).json({ code: 'UPLOAD_FAILED', message: errorMsg })
  } catch (error) {
    return next(error)
  }
})

uploadRouter.delete('/resumable/:id', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const session = await prisma.uploadSession.findFirst({ where: { id: String(req.params.id), userId: req.user!.id } })
    if (session && session.s3PartSize != null) await abortS3Multipart(session)
    return res.sendStatus(204)
  } catch (error) {
    return next(error)
  }
})
