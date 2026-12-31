import {
  AbortMultipartUploadCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  type ListMultipartUploadsCommandInput,
  type ListMultipartUploadsCommandOutput,
  type S3Client,
} from '@aws-sdk/client-s3'
import type { UploadSession } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'
import { matchesUploadedObject } from './publication.js'
import { busyError, hasUploadId, type LockedSession, upstreamError } from './s3-multipart-state.js'

export const OPERATION_MS = 600_000

type ProviderTarget = { bucket: string; key: string; abortSignal: AbortSignal }
type UploadCursor = Pick<ListMultipartUploadsCommandInput, 'KeyMarker' | 'UploadIdMarker'>
export type Config = Awaited<ReturnType<typeof getS3ConfigForAccount>>
export type ProviderLease = { config: Config; client: S3Client; abortSignal: AbortSignal }

export function isS3Error(error: unknown, { name, status }: { name: string; status?: number }) {
  const failure = error as { name?: string; $metadata?: { httpStatusCode?: number } } | null
  return (
    failure?.name === name ||
    (status !== undefined && failure?.$metadata?.httpStatusCode === status)
  )
}

export async function abortProviderUpload(
  client: S3Client,
  { bucket, key, uploadId, abortSignal }: ProviderTarget & { uploadId: string },
) {
  try {
    await client.send(
      new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }),
      { abortSignal },
    )
    return true
  } catch (error) {
    if (!isS3Error(error, { name: 'NoSuchUpload' })) throw error
    return false
  }
}

function nextUploadCursor(page: ListMultipartUploadsCommandOutput, previous: UploadCursor): UploadCursor | null {
  if (!page.IsTruncated) return null
  const { NextKeyMarker: KeyMarker, NextUploadIdMarker: UploadIdMarker } = page
  if (KeyMarker === undefined || KeyMarker === '' ||
      (KeyMarker === previous.KeyMarker && UploadIdMarker === previous.UploadIdMarker))
    throw upstreamError()
  return { KeyMarker, UploadIdMarker }
}

export async function cleanUnknownUpload(
  client: S3Client,
  { bucket, key, abortSignal }: ProviderTarget,
) {
  // WHY: After a lost Create response, abort only exact matches for the unique session key.
  let cursor: UploadCursor = {}
  for (;;) {
    abortSignal.throwIfAborted()
    const page = await client.send(
      new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: key, ...cursor }),
      { abortSignal },
    )
    for (const upload of page.Uploads ?? []) {
      if (upload.Key !== key) continue
      if (!hasUploadId(upload.UploadId)) throw upstreamError()
      abortSignal.throwIfAborted()
      await abortProviderUpload(client, { bucket, key, uploadId: upload.UploadId, abortSignal })
    }
    const next = nextUploadCursor(page, cursor)
    if (!next) return
    cursor = next
  }
}

export async function objectMatches(
  client: S3Client,
  { bucket, key, session, abortSignal }: ProviderTarget & { session: UploadSession },
) {
  try {
    const object = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal,
    })
    return matchesUploadedObject(object, session)
  } catch (error) {
    if (isS3Error(error, { name: 'NotFound', status: HTTP.NOT_FOUND })) return false
    throw error
  }
}

export function requireAccountId(session: UploadSession) {
  const accountId = session.targetConnectedAccountId
  if (typeof accountId !== 'string' || accountId === '')
    throw new HttpError(HTTP.CONFLICT, 'ACCOUNT_DISCONNECTED', 'Storage was disconnected.')
  return accountId
}

export async function withS3Upload<T>(
  session: LockedSession,
  {
    work,
    requestSignal,
  }: { work: (lease: ProviderLease) => Promise<T>; requestSignal?: AbortSignal },
) {
  const config = await getS3ConfigForAccount(requireAccountId(session), session.userId)
  const { client, release: releaseClient } = acquireS3Client(config)
  // WHY: The operation deadline precedes lease expiry, when another request may replay the part.
  const expiresAt = session.s3UpdatedAt.getTime() + OPERATION_MS
  const deadline = AbortSignal.timeout(Math.max(1, expiresAt - Date.now()))
  const signal = requestSignal ? AbortSignal.any([deadline, requestSignal]) : deadline
  try {
    if (expiresAt <= Date.now()) throw busyError()
    return await work({ config, client, abortSignal: signal })
  } catch (error) {
    if (error instanceof HttpError) throw error
    throw upstreamError()
  } finally {
    releaseClient()
  }
}
