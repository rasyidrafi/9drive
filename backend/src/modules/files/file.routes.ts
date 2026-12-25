import { fileSearch } from './search.js'
import { Router } from 'express'
import { google } from 'googleapis'
import { z } from 'zod'
import type { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { env } from '../../config/env.js'
import { requireAuth, type AuthRequest } from '../../middleware/auth.middleware.js'
import { hashToken, randomToken } from '../../utils/crypto.js'
import { getAuthedGoogleClient, moveGoogleFileToAppFolder, syncGoogleAppFolderFiles, syncGoogleQuota } from '../google/google.service.js'
import { deleteS3Object, syncS3Quota, createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { streamProviderFile } from './stream-file.js'
import { issuePreview, resolvePreview } from '../renditions/session.js'
import { deliverMedia, deliverMedium } from '../renditions/delivery.js'
import { directPlaybackUrl } from '../renditions/direct.js'
import { fileDto } from './file-dto.js'
import { assertThumbnailVersion, getThumbnail, lookupThumbnail, matchesThumbnailETag, thumbnailETag } from '../media/delivery.js'
import { googleDownloadExportMimeTypes, normalizeHeaders, withExtension } from './stream-google-file.js'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import { once } from 'node:events'
import { Readable } from 'node:stream'
import { ZipArchive } from 'archiver'
import { createAuditLog } from '../../utils/audit.js'
import { thumbnailSettingsRouter } from './thumbnail-settings.routes.js'



export const fileRouter = Router()

fileRouter.get('/preview/:token', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const file = await resolvePreview(req.params.token)
  return streamProviderFile(file, req.headers.range, res, { disposition: 'inline' })
})

fileRouter.get('/preview/:token/*asset', async (req, res) => {
  res.set('Cache-Control', 'private, no-store')
  const file = await resolvePreview(req.params.token)
  return deliverMedia(file, req.params.asset, res)
})

// Set this before auth too: an expired session or denied file must never turn
// into a cacheable thumbnail response.
fileRouter.use('/:id/thumbnail', (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store')
  res.vary('Authorization')
  next()
})

fileRouter.use(requireAuth)
fileRouter.use(thumbnailSettingsRouter)

fileRouter.get('/:id/medium', async (req: AuthRequest, res) => {
  res.set('Cache-Control', 'private, no-store').vary('Authorization')
  const file = await prisma.file.findFirst({ where: {
    id: String(req.params.id), userId: req.user!.id, status: 'active', deletedAt: null,
    mimeType: { startsWith: 'image/' }, connectedAccount: { status: 'connected' },
  } })
  if (!file) return res.status(404).end()
  if (req.query.v !== undefined) {
    if (typeof req.query.v !== 'string') return res.status(400).end()
    assertThumbnailVersion(file, req.query.v)
  }
  return deliverMedium(file, res)
})

fileRouter.get('/', async (req: AuthRequest, res, next) => {
  try {
    const query = z.object({
      folderId: z.string().optional(),
      q: z.string().trim().max(255).optional(),
      kind: z.enum(['image', 'video', 'media', 'pdf', 'doc', 'archive']).optional(),
      accountId: z.string().optional(),
      minSize: z.coerce.number().optional(),
      maxSize: z.coerce.number().optional(),
      startDate: z.string().datetime().optional(),
      endDate: z.string().datetime().optional(),
      limit: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(200)).optional(),
      cursor: z.string().min(1).optional(),
      sort: z.enum(['newest', 'oldest', 'name']).optional(),
      starred: z.literal('1').optional(),
      idsOnly: z.literal('1').optional(),
      fileId: z.string().min(1).optional(),
      folderCounts: z.literal('1').optional()
    }).parse(req.query)

    const typeFilters: Record<string, string[]> = {
      image: ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml'],
      video: ['video/mp4', 'video/mpeg', 'video/ogg', 'video/quicktime', 'video/webm'],
      pdf: ['application/pdf'],
      doc: ['application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'text/plain'],
      archive: ['application/zip', 'application/x-rar-compressed', 'application/x-tar', 'application/x-7z-compressed']
    }

    const search = query.q ? await fileSearch(req.user!.id, query.q) : undefined
    if (search) res.set('Cache-Control', 'private, no-store')
    const where: Prisma.FileWhereInput = {
      userId: req.user!.id,
      status: 'active',
      ...(query.folderId ? { folderId: query.folderId } : {}),
      ...search?.filter,
      ...(query.fileId ? { id: query.fileId } : {}),
      ...(query.starred ? { starred: true } : {}),
      ...(query.accountId ? { connectedAccountId: query.accountId } : {}),
      ...(query.kind === 'media'
        ? { OR: [{ mimeType: { startsWith: 'image/' } }, { mimeType: { startsWith: 'video/' } }] }
        : query.kind ? { mimeType: { in: typeFilters[query.kind] } } : {}),
      ...(query.minSize !== undefined || query.maxSize !== undefined ? {
        sizeBytes: {
          ...(query.minSize !== undefined ? { gte: BigInt(query.minSize) } : {}),
          ...(query.maxSize !== undefined ? { lte: BigInt(query.maxSize) } : {})
        }
      } : {}),
      ...(query.startDate || query.endDate ? {
        createdAt: {
          ...(query.startDate ? { gte: new Date(query.startDate) } : {}),
          ...(query.endDate ? { lt: new Date(query.endDate) } : {})
        }
      } : {})
    }

    if (query.idsOnly) {
      const rows = await prisma.file.findMany({ where, select: { id: true } })
      return res.json({ ids: rows.map(row => row.id) })
    }

    const limit = query.limit ?? (query.cursor ? 200 : undefined)
    const direction = query.sort === 'oldest' ? 'asc' : 'desc'
    const orderBy: Prisma.FileOrderByWithRelationInput | Prisma.FileOrderByWithRelationInput[] = query.sort === 'name'
      ? [{ name: 'asc' }, { id: 'asc' }]
      : limit !== undefined || query.sort
        ? [{ createdAt: direction }, { id: direction }]
        : { createdAt: 'desc' }

    let pageWhere = where
    if (query.cursor) {
      // Resolve the cursor inside the same owner and filter scope before using its sort keys.
      const anchor = await prisma.file.findFirst({
        where: { AND: [where, { id: query.cursor }] },
        select: { id: true, createdAt: true, name: true }
      })
      if (!anchor) return res.status(400).json({ code: 'INVALID_CURSOR', message: 'The cursor does not match this file listing.' })
      const after = query.sort === 'name'
        ? [{ name: { gt: anchor.name } }, { name: anchor.name, id: { gt: anchor.id } }]
        : direction === 'asc'
          ? [{ createdAt: { gt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { gt: anchor.id } }]
          : [{ createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } }]
      pageWhere = { AND: [where, { OR: after }] }
    }

    const [rows, total, counts] = await Promise.all([
      prisma.file.findMany({
        where: pageWhere,
        include: {
          connectedAccount: { select: { id: true, email: true, provider: true } },
          folder: { select: { id: true, name: true } }
        },
        orderBy,
        ...(limit !== undefined ? { take: limit + 1 } : {})
      }),
      limit !== undefined ? prisma.file.count({ where }) : undefined,
      query.folderCounts && !query.folderId && !query.cursor
        ? prisma.file.groupBy({
            by: ['folderId'],
            where: { userId: req.user!.id, status: 'active', folderId: { not: null } },
            _count: { _all: true }
          })
        : undefined
    ])
    const page = limit === undefined ? rows : rows.slice(0, limit)
    const files = page.map(file => {
      const matchedTasks = search?.evidence.get(file.id)
      return matchedTasks ? { ...fileDto(file), matchedTasks } : fileDto(file)
    })
    return res.json({
      files,
      ...(limit !== undefined ? { total, nextCursor: rows.length > limit ? page[limit - 1].id : null } : {}),
      ...(counts ? { folderCounts: Object.fromEntries(counts.flatMap(row => row.folderId === null ? [] : [[row.folderId, row._count._all]])) } : {})
    })
  } catch (error) {
    return next(error)
  }
})

const batchFileSchema = z.object({ fileIds: z.array(z.string().min(1)).min(1).max(100) })

fileRouter.patch('/batch', async (req: AuthRequest, res, next) => {
  try {
    const body = batchFileSchema.extend({ folderId: z.string().nullable().optional() }).parse(req.body)
    if (body.folderId) await prisma.folder.findFirstOrThrow({ where: { id: body.folderId, userId: req.user!.id, deletedAt: null } })
    const result = await prisma.file.updateMany({ where: { id: { in: body.fileIds }, userId: req.user!.id, status: 'active' }, data: { folderId: body.folderId ?? null, localPlacement: true } })
    await createAuditLog(req.user!.id, 'MOVE_FILES', 'file', undefined, { count: result.count, folderId: body.folderId })
    return res.json({ status: 'ok', moved: result.count })
  } catch (error) {
    return next(error)
  }
})

fileRouter.delete('/batch', async (req: AuthRequest, res, next) => {
  try {
    const body = batchFileSchema.parse(req.body)
    const files = await prisma.file.findMany({ where: { id: { in: body.fileIds }, userId: req.user!.id, status: 'active' } })
    const result = await prisma.file.updateMany({
      where: { id: { in: body.fileIds }, userId: req.user!.id, status: 'active' },
      data: { status: 'deleted', deletedAt: new Date(), providerMissing: false }
    })
    for (const f of files) {
      await createAuditLog(req.user!.id, 'TRASH_FILE', 'file', f.id, { name: f.name })
    }
    return res.json({ status: 'ok', deleted: result.count })
  } catch (error) {
    return next(error)
  }
})

fileRouter.get('/trash', async (req: AuthRequest, res, next) => {
  try {
    const query = z.object({ q: z.string().trim().max(255).optional() }).parse(req.query)
    const files = await prisma.file.findMany({
      where: {
        userId: req.user!.id,
        status: 'deleted',
        ...(query.q ? { name: { contains: query.q } } : {})
      },
      include: {
        connectedAccount: { select: { id: true, email: true, provider: true } },
        folder: { select: { id: true, name: true } }
      },
      orderBy: { deletedAt: 'desc' }
    })
    return res.json({ files: files.map(fileDto) })
  } catch (error) {
    return next(error)
  }
})

fileRouter.post('/batch/restore', async (req: AuthRequest, res, next) => {
  try {
    const body = batchFileSchema.parse(req.body)
    const files = await prisma.file.findMany({
      where: { id: { in: body.fileIds }, userId: req.user!.id, status: 'deleted' },
      include: { connectedAccount: true, folder: { select: { deletedAt: true } } }
    })
    const restoredIds: string[] = []
    const failed: Array<{ fileId: string; message: string }> = []

    for (const file of files) {
      try {
        // Folders can't be restored, so files from a deleted folder come back at the root.
        const folderDeleted = Boolean(file.folder?.deletedAt)
        if (folderDeleted && file.provider === 'google_drive') await moveGoogleFileToAppFolder(file.connectedAccount, file.providerFileId)
        await prisma.file.update({ where: { id: file.id }, data: { status: 'active', deletedAt: null, providerMissing: false, ...(folderDeleted ? { folderId: null, localPlacement: true } : {}) } })
        restoredIds.push(file.id)
        await createAuditLog(req.user!.id, 'RESTORE_FILE', 'file', file.id, { name: file.name })
      } catch (error) {
        console.error(`Failed to restore file ${file.id}:`, error instanceof Error ? error.message : error)
        failed.push({ fileId: file.id, message: 'This file could not be restored from its storage account.' })
      }
    }

    if (restoredIds.length === 0 && failed.length > 0) {
      return res.status(400).json({ code: 'FILES_RESTORE_FAILED', message: 'No files were restored.', restored: 0, restoredIds, failed })
    }
    return res.json({ status: 'ok', restored: restoredIds.length, restoredIds, failed })
  } catch (error) {
    return next(error)
  }
})

fileRouter.delete('/batch/permanent', async (req: AuthRequest, res, next) => {
  try {
    const body = batchFileSchema.parse(req.body)
    const files = await prisma.file.findMany({
      where: { id: { in: body.fileIds }, userId: req.user!.id, status: 'deleted' },
      include: { connectedAccount: true }
    })
    const deletedIds: string[] = []
    const syncedAccountIds = new Set<string>()
    const failed: Array<{ fileId: string; message: string }> = []

    for (const file of files) {
      try {
        if (file.provider === 's3') {
          await deleteS3Object(file)
        } else {
          const auth = await getAuthedGoogleClient(file.connectedAccount)
          const drive = google.drive({ version: 'v3', auth })
          await drive.files.delete({ fileId: file.providerFileId })
        }
        deletedIds.push(file.id)
        syncedAccountIds.add(file.connectedAccountId)
        await createAuditLog(req.user!.id, 'PERMANENT_DELETE_FILE', 'file', file.id, { name: file.name })
      } catch (error) {
        failed.push({ fileId: file.id, message: error instanceof Error ? error.message : 'Delete failed' })
      }
    }

    if (deletedIds.length > 0) {
      await prisma.file.deleteMany({
        where: { id: { in: deletedIds }, userId: req.user!.id }
      })
    }

    for (const accountId of syncedAccountIds) {
      const account = files.find((file) => file.connectedAccountId === accountId)?.connectedAccount
      if (account?.provider === 's3') {
        await syncS3Quota(accountId).catch(() => undefined)
      } else {
        await syncGoogleQuota(accountId).catch(() => undefined)
      }
    }

    if (deletedIds.length === 0 && failed.length > 0) {
      return res.status(400).json({ code: 'FILES_DELETE_FAILED', message: 'No files were permanently deleted.', deleted: 0, failed })
    }
    return res.json({ status: 'ok', deleted: deletedIds.length, failed })
  } catch (error) {
    return next(error)
  }
})

fileRouter.get('/shared-links', async (req: AuthRequest, res, next) => {
  try {
    const shares = await prisma.fileShare.findMany({
      where: { userId: req.user!.id, enabled: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
      include: { file: { include: { connectedAccount: { select: { email: true, provider: true } }, folder: { select: { id: true, name: true } } } } },
      orderBy: { createdAt: 'desc' },
    })
    return res.json({
      shares: shares.filter((share) => share.file.status === 'active').map((share) => {
        const url = share.token ? `${env.FRONTEND_URL}/public/files/${share.token}` : null
        return {
          id: share.id,
          url,
          createdAt: share.createdAt.toISOString(),
          expiresAt: share.expiresAt?.toISOString() ?? null,
          file: fileDto(share.file),
        }
      })
    })
  } catch (error) {
    return next(error)
  }
})

fileRouter.post('/sync-google', async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({ connectedAccountId: z.string().min(1).optional() }).parse(req.body ?? {})
    const accounts = await prisma.connectedAccount.findMany({
      where: { userId: req.user!.id, provider: 'google_drive', status: 'connected', ...(body.connectedAccountId ? { id: body.connectedAccountId } : {}) },
      select: { id: true },
    })

    const results = []
    for (const account of accounts) results.push(await syncGoogleAppFolderFiles(account.id, req.user!.id))

    return res.json({
      status: 'ok',
      results,
    })
  } catch (error) {
    return next(error)
  }
})

fileRouter.get('/:id', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id }, include: { connectedAccount: { select: { id: true, email: true, provider: true } }, folder: { select: { id: true, name: true } } } })
    return res.json({ file: fileDto(file) })
  } catch (error) {
    return next(error)
  }
})

fileRouter.patch('/:id', async (req: AuthRequest, res, next) => {
  try {
    const body = z.object({ name: z.string().min(1).max(255).optional(), folderId: z.string().nullable().optional() }).parse(req.body)
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id }, include: { connectedAccount: true } })
    const drive = file.provider === 's3' ? null : google.drive({ version: 'v3', auth: await getAuthedGoogleClient(file.connectedAccount) })
    if (body.folderId) await prisma.folder.findFirstOrThrow({ where: { id: body.folderId, userId: req.user!.id, deletedAt: null } })
    if (body.name && drive) await drive.files.update({ fileId: file.providerFileId, requestBody: { name: body.name } })
    const updated = await prisma.file.update({ where: { id: file.id }, data: { ...(body.name ? { name: body.name } : {}), ...(body.folderId !== undefined ? { folderId: body.folderId, localPlacement: true } : {}) }, include: { connectedAccount: { select: { id: true, email: true, provider: true } }, folder: { select: { id: true, name: true } } } })
    await createAuditLog(req.user!.id, 'UPDATE_FILE', 'file', updated.id, { name: updated.name, updates: body })
    return res.json({ file: fileDto(updated) })
  } catch (error) {
    return next(error)
  }
})

fileRouter.post('/:id/share', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id, status: 'active' } })
    const existingShare = await prisma.fileShare.findFirst({ where: { fileId: file.id, userId: req.user!.id, enabled: true, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }, orderBy: { createdAt: 'desc' } })

    let shareId = existingShare?.id
    let token = existingShare?.token
    if (!existingShare) {
      token = randomToken(32)
      const share = await prisma.fileShare.create({ data: { fileId: file.id, userId: req.user!.id, token, tokenHash: hashToken(token) } })
      shareId = share.id
    }

    return res.status(existingShare ? 200 : 201).json({ url: `${env.FRONTEND_URL}/public/files/${token}`, shareId })
  } catch (error) {
    return next(error)
  }
})

fileRouter.post('/:id/public-permission', requireAuth, async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id }, include: { connectedAccount: true } })
    if (file.provider !== 'google_drive') {
      return res.status(400).json({ code: 'UNSUPPORTED_PROVIDER', message: 'Only Google Drive files can be made public.' })
    }
    const auth = await getAuthedGoogleClient(file.connectedAccount)
    const drive = google.drive({ version: 'v3', auth })
    // Explicit, user-initiated sharing: anyone with the link can view, not edit.
    await drive.permissions.create({
      fileId: file.providerFileId,
      requestBody: {
        role: 'reader',
        type: 'anyone'
      }
    })
    const metadata = await drive.files.get({ fileId: file.providerFileId, fields: 'webViewLink,webContentLink' })
    return res.json({ status: 'ok', url: metadata.data.webViewLink ?? metadata.data.webContentLink })
  } catch (error: any) {
    return res.status(500).json({ code: 'GOOGLE_API_ERROR', message: error.message || 'Failed to update Google Drive permissions.' })
  }
})

fileRouter.delete('/:id/share', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    await prisma.fileShare.updateMany({ where: { fileId, userId: req.user!.id, enabled: true }, data: { enabled: false } })
    return res.json({ status: 'ok' })
  } catch (error) {
    return next(error)
  }
})

fileRouter.post('/:id/preview-token', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id, status: 'active', deletedAt: null, connectedAccount: { status: 'connected' } } })
    const video = file.mimeType.startsWith('video/')
    const driveUrl = video && file.provider === 'google_drive'
      ? `https://drive.google.com/file/d/${encodeURIComponent(file.providerFileId)}/preview` : undefined
    const directUrl = video && file.provider === 's3' ? await directPlaybackUrl(file) : undefined
    return res.status(201).set('Cache-Control', 'no-store').json({ ...issuePreview(file, req.user!.sessionId), driveUrl, directUrl })
  } catch (error) {
    return next(error)
  }
})

fileRouter.get('/:id/view-url', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id }, include: { connectedAccount: true } })
    if (file.provider === 's3') return res.json({ url: null })
    const auth = await getAuthedGoogleClient(file.connectedAccount)
    const drive = google.drive({ version: 'v3', auth })
    const metadata = await drive.files.get({ fileId: file.providerFileId, fields: 'webViewLink,webContentLink' })
    return res.json({ url: metadata.data.webViewLink ?? metadata.data.webContentLink })
  } catch (error) {
    return next(error)
  }
})

fileRouter.get('/:id/thumbnail', async (req: AuthRequest, res, next) => {
  try {
    const { file, job } = await lookupThumbnail(req.user!.id, String(req.params.id))
    if (res.destroyed) return
    const version = req.query.v
    if (version !== undefined && (typeof version !== 'string' || !version)) {
      return res.status(400).json({ code: 'VALIDATION_ERROR', message: 'Invalid thumbnail version.' })
    }
    if (version !== undefined) assertThumbnailVersion(file, version)
    const thumbnail = await getThumbnail(file, job)
    if (res.destroyed) return
    if (!thumbnail) {
      // res.json()/send() can auto-generate an ETag and turn even a 202 into a
      // 304 (notably for If-None-Match: *). Pending is never a representation.
      const pending = Buffer.from('{"status":"pending"}')
      return res.status(202).set('Retry-After', '2').type('application/json')
        .set('Content-Length', String(pending.length)).end(pending)
    }
    // Unversioned requests and the rollback switch are always no-store and
    // unconditional, including for If-None-Match: *. Authorization and the
    // post-read version fence have both completed before considering a 304.
    if (version !== undefined && process.env.THUMBNAIL_REVALIDATION !== 'false') {
      const etag = thumbnailETag(file, thumbnail)
      // If-Match takes precedence over If-None-Match and uses strong
      // comparison. We do not publish a Last-Modified time.
      if (req.headers['if-match'] !== undefined && !matchesThumbnailETag(req.headers['if-match'], etag, false)) {
        return res.status(412).end()
      }
      res.set('Cache-Control', 'private, no-cache, no-transform').set('ETag', etag)
      if (matchesThumbnailETag(req.headers['if-none-match'], etag)) return res.status(304).end()
    }
    // Use end() rather than Express send(): Express otherwise performs an
    // implicit freshness check, even on a deliberately no-store response.
    return res.status(200).type('image/webp').set('Content-Length', String(thumbnail.length)).end(thumbnail)
  } catch (error) {
    return next(error)
  }
})

fileRouter.get('/:id/download', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id }, include: { connectedAccount: true } })
    return streamProviderFile(file, req.headers.range, res, { disposition: 'attachment' })
  } catch (error) {
    return next(error)
  }
})

fileRouter.delete('/:id', async (req: AuthRequest, res, next) => {
  try {
    const fileId = String(req.params.id)
    const file = await prisma.file.findFirstOrThrow({ where: { id: fileId, userId: req.user!.id, status: 'active' } })
    await prisma.file.update({ where: { id: file.id }, data: { status: 'deleted', deletedAt: new Date(), providerMissing: false } })
    await createAuditLog(req.user!.id, 'TRASH_FILE', 'file', file.id, { name: file.name })
    return res.json({ status: 'ok' })
  } catch (error) {
    return next(error)
  }
})

fileRouter.post('/batch-download', async (req: AuthRequest, res, next) => {
  try {
    const body = batchFileSchema.parse(req.body)
    const ids = new Set(body.fileIds)
    const files = await prisma.file.findMany({
      where: { id: { in: [...ids] }, userId: req.user!.id, status: 'active' },
      include: { connectedAccount: true }
    })
    if (res.destroyed) return
    if (files.length !== ids.size) {
      return res.status(404).json({ code: 'FILES_NOT_FOUND', message: 'One or more files were not found.' })
    }

    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', 'attachment; filename="9drive-download.zip"')

    const archive = new ZipArchive({ zlib: { level: 9 } })
    const transfer = new AbortController()
    const { signal } = transfer
    const abort = () => transfer.abort()
    let stream: Readable | undefined
    archive.on('error', abort)
    archive.on('warning', abort)
    res.once('close', abort)

    try {
      archive.pipe(res)
      for (const file of files) {
        let fileName = file.name
        if (file.provider === 's3') {
          const config = await getS3ConfigForAccount(file.connectedAccountId)
          signal.throwIfAborted()
          const client = createS3Client(config)
          const response = await client.send(
            new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }), { abortSignal: signal }
          )
          if (!(response.Body instanceof Readable)) throw new Error('S3 file body unavailable')
          stream = response.Body
        } else {
          const auth = await getAuthedGoogleClient(file.connectedAccount)
          const headers = normalizeHeaders(await auth.getRequestHeaders())
          const exportTarget = googleDownloadExportMimeTypes[file.mimeType]
          if (exportTarget) {
            fileName = withExtension(file.name, exportTarget.extension)
          }
          const url = exportTarget
            ? `https://www.googleapis.com/drive/v3/files/${file.providerFileId}/export?mimeType=${encodeURIComponent(exportTarget.mimeType)}`
            : `https://www.googleapis.com/drive/v3/files/${file.providerFileId}?alt=media`
          const response = await fetch(url, { headers, signal })
          if (!response.ok || !response.body) {
            void response.body?.cancel().catch(() => {})
            throw new Error('Google Drive file body unavailable')
          }
          stream = Readable.fromWeb(response.body as any)
        }
        const source = stream
        source.once('error', abort)
        source.once('close', () => { if (!source.readableEnded) abort() })
        if (source.destroyed && !source.readableEnded) abort()
        signal.throwIfAborted()
        // Consume one provider body at a time, so any later failure cannot leave
        // queued streams open or finalize a ZIP missing the failed entry.
        await Promise.all([
          once(archive, 'entry', { signal }),
          (async () => { archive.append(source, { name: fileName }) })()
        ])
        stream = undefined
      }

      await Promise.all([once(res, 'finish', { signal }), (async () => archive.finalize())()])
    } catch {
      archive.unpipe(res)
      abort()
      stream?.destroy()
      archive.abort().destroy()
      if (res.destroyed) return
      if (res.headersSent) {
        res.destroy()
        return
      }
      res.removeHeader('Content-Disposition')
      res.removeHeader('Content-Type')
      return res.status(502).json({ code: 'ZIP_DOWNLOAD_FAILED', message: 'Could not download every requested file.' })
    } finally {
      res.off('close', abort)
    }
  } catch (error) {
    return next(error)
  }
})
