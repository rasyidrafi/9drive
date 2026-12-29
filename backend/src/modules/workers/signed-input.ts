import { GetObjectCommand } from '@aws-sdk/client-s3'
import { sourceCondition } from '../s3/source-condition.js'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import type { Response } from 'express'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'

const SECOND_MS = 1000
const MAX_SECONDS = 90
export type InputGrant = { file: File; leaseExpiresAt: Date | null; range?: string; etag?: string }

function permits(url: URL, { range, condition }: { range?: string; condition?: string }) {
  const headers = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
  return url.protocol === 'https:' && !url.username && !url.password && Boolean(url.searchParams.get('X-Amz-Signature')) &&
    (range === undefined || headers.includes('range')) && (condition === undefined || headers.includes(condition))
}

export async function signedInput({ file, leaseExpiresAt, range, etag }: InputGrant): Promise<{ url: string; etag?: string; lastModified?: string; sha256?: string } | null> {
  if (file.provider !== 's3' || leaseExpiresAt === null) return null
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  const expiresIn = Math.min(MAX_SECONDS, Math.floor((leaseExpiresAt.getTime() - Date.now()) / SECOND_MS))
  if (expiresIn <= 0) return null
  const { client, release } = acquireS3Client(config)
  try {
    const condition = etag === undefined ? undefined : sourceCondition(etag)
    const command = new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId, Range: range, ...condition?.command })
    const signed = await getSignedUrl(client, command, { expiresIn, signableHeaders: new Set(['range', 'if-match', 'if-unmodified-since']) })
    if (!permits(new URL(signed), { range, condition: condition?.header })) return null
    return { url: signed, ...condition?.ticket }
  } finally {
    release()
  }
}

export async function offerInput(res: Response, grant: InputGrant & { check: () => Promise<unknown> }) {
  const ticket = await signedInput(grant).catch(() => null)
  if (!ticket) throw new HttpError(HTTP.SERVICE_UNAVAILABLE, 'PROCESSING_INPUT_UNAVAILABLE', 'Processing input unavailable.')
  await grant.check()
  res.set({ 'Cache-Control': 'private, no-store', 'X-9Drive-Input': 's3' }).json(ticket)
  return true
}
