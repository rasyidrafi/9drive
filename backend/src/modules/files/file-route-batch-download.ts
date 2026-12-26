import { once } from 'node:events'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import type { Prisma } from '@prisma/client'
import { ZipArchive } from 'archiver'
import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { HTTP } from '../../utils/http-status.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { createS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { batchFileSchema } from './file-route-batch.js'
import {
  googleDownloadExportMimeTypes,
  normalizeHeaders,
  withExtension,
} from './stream-google-file.js'

const ZIP_COMPRESSION_LEVEL = 9
type DownloadFile = Prisma.FileGetPayload<{ include: { connectedAccount: true } }>
type ExportTarget = { mimeType: string; extension: string }
type BatchStreamContext = {
  archive: ZipArchive
  res: Response
  signal: AbortSignal
  abort: () => void
}

function isDestroyed(res: Response): boolean {
  return res.destroyed
}

const downloadExportMimeTypes = new Map<string, ExportTarget>(
  Object.entries(googleDownloadExportMimeTypes),
)

function googleExportTarget(mimeType: string): ExportTarget | undefined {
  return downloadExportMimeTypes.get(mimeType)
}

async function openS3Body(file: DownloadFile, signal: AbortSignal) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  signal.throwIfAborted()
  const client = createS3Client(config)
  const response = await client.send(
    new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }),
    { abortSignal: signal },
  )
  if (!(response.Body instanceof Readable)) throw new Error('S3 file body unavailable')
  return { stream: response.Body, name: file.name }
}

async function openGoogleBody(file: DownloadFile, signal: AbortSignal) {
  const auth = await getAuthedGoogleClient(file.connectedAccount)
  const headers = normalizeHeaders(await auth.getRequestHeaders())
  const target = googleExportTarget(file.mimeType)
  const name = target !== undefined ? withExtension(file.name, target.extension) : file.name
  const url =
    target !== undefined
      ? `https://www.googleapis.com/drive/v3/files/${file.providerFileId}/export?mimeType=${encodeURIComponent(target.mimeType)}`
      : `https://www.googleapis.com/drive/v3/files/${file.providerFileId}?alt=media`
  const response = await fetch(url, { headers, signal })
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error('Google Drive file body unavailable')
  }
  return { stream: Readable.fromWeb(response.body as ReadableStream<Uint8Array>), name }
}

async function openProviderBody(file: DownloadFile, signal: AbortSignal) {
  if (file.provider === 's3') return await openS3Body(file, signal)
  return await openGoogleBody(file, signal)
}

function attachSourceAbort(source: Readable, abort: () => void) {
  source.once('error', abort)
  source.once('close', () => {
    if (!source.readableEnded) abort()
  })
  if (source.destroyed && !source.readableEnded) abort()
}

async function appendZipEntry(input: {
  archive: ZipArchive
  source: Readable
  name: string
  signal: AbortSignal
}) {
  // WHY: Consume one provider body at a time, so any later failure cannot leave queued streams open or finalize a ZIP missing the failed entry.
  await Promise.all([
    once(input.archive, 'entry', { signal: input.signal }),
    Promise.resolve().then(() => {
      input.archive.append(input.source, { name: input.name })
    }),
  ])
}

function cleanupZipFailure(input: {
  archive: ZipArchive
  res: Response
  abort: () => void
  source: Readable | undefined
}) {
  const { archive, res, abort, source } = input
  archive.unpipe(res)
  abort()
  source?.destroy()
  archive.abort().destroy()
  if (isDestroyed(res)) return
  if (res.headersSent) {
    res.destroy()
    return
  }
  res.removeHeader('Content-Disposition')
  res.removeHeader('Content-Type')
  res.status(HTTP.BAD_GATEWAY).json({
    code: 'ZIP_DOWNLOAD_FAILED',
    message: 'Could not download every requested file.',
  })
}

async function streamZipFiles(input: { context: BatchStreamContext; files: DownloadFile[] }) {
  const { archive, res, signal, abort } = input.context
  let source: Readable | undefined
  try {
    archive.pipe(res)
    for (const file of input.files) {
      const opened = await openProviderBody(file, signal)
      source = opened.stream
      attachSourceAbort(source, abort)
      signal.throwIfAborted()
      await appendZipEntry({ archive, source, name: opened.name, signal })
      source = undefined
    }
    await Promise.all([
      once(res, 'finish', { signal }),
      Promise.resolve().then(() => archive.finalize()),
    ])
  } catch {
    cleanupZipFailure({ archive, res, abort, source })
  } finally {
    res.off('close', abort)
  }
}

export async function downloadBatchFiles(req: AuthRequest, res: Response) {
  const body = batchFileSchema.parse(req.body)
  const requestedIds = new Set(body.fileIds)
  const files = await prisma.file.findMany({
    where: {
      id: { in: [...requestedIds] },
      userId: authenticatedUser(req).id,
      status: 'active',
    },
    include: { connectedAccount: true },
  })
  if (isDestroyed(res)) return
  if (files.length !== requestedIds.size) {
    return res.status(HTTP.NOT_FOUND).json({
      code: 'FILES_NOT_FOUND',
      message: 'One or more files were not found.',
    })
  }
  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', 'attachment; filename="9drive-download.zip"')
  const archive = new ZipArchive({ zlib: { level: ZIP_COMPRESSION_LEVEL } })
  const transfer = new AbortController()
  const abort = () => transfer.abort()
  archive.on('error', abort)
  archive.on('warning', abort)
  res.once('close', abort)
  await streamZipFiles({
    context: { archive, res, signal: transfer.signal, abort },
    files,
  })
}
