import { HeadObjectCommand } from '@aws-sdk/client-s3'
import type { Prisma } from '@prisma/client'
import type { Response } from 'express'
import { prisma } from '../../config/prisma.js'
import { type AuthRequest, authenticatedUser } from '../../middleware/auth.middleware.js'
import { getAuthedGoogleClient } from '../google/google.service.js'
import { google } from '../google/google-sdk.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

const PROVIDER_TIMEOUT_MS = 10_000
const STATUS_NOT_FOUND = 404
const STATUS_UNAVAILABLE = 503
type FileWithAccount = Prisma.FileGetPayload<{ include: { connectedAccount: true } }>

function isMissingS3(error: unknown) {
  if (typeof error !== 'object' || error === null) return false
  const providerError = error as {
    name?: string
    code?: string | number
    status?: number
    response?: { status?: number }
    $metadata?: { httpStatusCode?: number }
  }
  if (providerError.name === 'NoSuchBucket' || providerError.code === 'NoSuchBucket') return false
  return providerError.name === 'NotFound' || providerError.name === 'NoSuchKey' ||
    providerError.code === 'NoSuchKey' || providerError.$metadata?.httpStatusCode === STATUS_NOT_FOUND
}

function isMissingGoogle(error: unknown, fileId: string) {
  if (typeof error !== 'object' || error === null) return false
  const providerError = error as { response?: { status?: number }; config?: { url?: string | URL } }
  if (providerError.response?.status !== STATUS_NOT_FOUND || providerError.config?.url == null) return false
  try {
    const url = new URL(providerError.config.url)
    return url.origin === 'https://www.googleapis.com' && url.pathname === `/drive/v3/files/${encodeURIComponent(fileId)}`
  } catch {
    return false
  }
}

async function probe(file: FileWithAccount, signal: AbortSignal): Promise<boolean> {
  if (file.provider === 's3') {
    const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
    signal.throwIfAborted()
    const { client, release } = acquireS3Client(config, { maxAttempts: 1 })
    try {
      try {
        await client.send(
          new HeadObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }),
          { abortSignal: signal },
        )
      } catch (error) {
        if (!signal.aborted && isMissingS3(error)) return false
        throw error
      }
    } finally {
      release()
    }
    return true
  }
  if (file.provider !== 'google_drive') throw new Error('Unsupported provider')
  const auth = await getAuthedGoogleClient(file.connectedAccount)
  signal.throwIfAborted()
  const result = await google
    .drive({ version: 'v3', auth })
    .files.get(
      { fileId: file.providerFileId, fields: 'id,trashed', supportsAllDrives: true },
      { signal, retry: false },
    )
    .catch((error: unknown) => {
      if (!signal.aborted && isMissingGoogle(error, file.providerFileId)) return null
      throw error
    })
  if (!result) return false
  if (typeof result.data.trashed !== 'boolean' || result.data.id !== file.providerFileId)
    throw new Error('Invalid provider response')
  return !result.data.trashed
}

async function probeWithDeadline(file: FileWithAccount, controller: AbortController) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race([
      probe(file, controller.signal),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(new Error('Response closed'))
        controller.signal.addEventListener('abort', onAbort, { once: true })
        timer = setTimeout(() => {
          reject(new Error('Provider timeout'))
          controller.abort()
        }, PROVIDER_TIMEOUT_MS)
      }),
    ])
  } catch {
    return undefined
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) controller.signal.removeEventListener('abort', onAbort)
  }
}

function notFound(res: Response) {
  return res.status(STATUS_NOT_FOUND).json({ code: 'FILE_NOT_FOUND', message: 'File not found.' })
}

async function respondAvailability({ req, res, controller, isClosed }: {
  req: AuthRequest; res: Response; controller: AbortController; isClosed: () => boolean
}) {
  res.set('Cache-Control', 'private, no-store').vary('Authorization')
  const userId = authenticatedUser(req).id
  const where = {
    id: String(req.params.id), userId, status: 'active', deletedAt: null,
    user: { status: 'active' }, connectedAccount: { userId, status: 'connected' },
  }
  const file = await prisma.file.findFirst({ where, include: { connectedAccount: true } })
  if (isClosed()) return
  if (!file) return notFound(res)
  const available = await probeWithDeadline(file, controller)
  if (isClosed()) return
  const current = await prisma.file.findFirst({
    where: {
      ...where,
      connectedAccountId: file.connectedAccountId,
      provider: file.provider,
      providerFileId: file.providerFileId,
    },
    select: { id: true },
  })
  if (isClosed()) return
  if (!current) return notFound(res)
  if (available === undefined) {
    return res.status(STATUS_UNAVAILABLE).json({
      code: 'AVAILABILITY_UNAVAILABLE',
      message: 'File availability could not be checked.',
    })
  }
  return res.json({ available })
}

export async function getFileAvailability(req: AuthRequest, res: Response) {
  const controller = new AbortController()
  let closed = false
  const onClose = () => { closed = true; controller.abort() }
  res.once('close', onClose)
  try {
    return await respondAvailability({ req, res, controller, isClosed: () => closed || res.destroyed })
  } finally {
    res.removeListener('close', onClose)
  }
}
