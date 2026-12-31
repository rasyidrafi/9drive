import { randomUUID } from 'node:crypto'
import { DeleteObjectCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from '@aws-sdk/client-s3'
import { isStrongEtagValue } from './source-condition.js'
import { loadQuotaHoldKeys, QuotaHoldSnapshotChangedError, requestQuotaRefresh, sameQuotaHoldKeys } from './quota-holds.js'
import { prisma } from '../../config/prisma.js'
import { acquireS3Client, type S3BucketConfig, type S3Config } from './s3-pool.js'

export { acquireS3Client, createS3Client, MAX_POOLED_S3_CLIENTS, S3_CLIENT_IDLE_TTL_MS, type AcquiredS3Client } from './s3-pool.js'

const ZERO_BYTES = 0n
const MAX_PROVIDER_FILE_ID_CHARACTERS = 191
const MAX_FILE_NAME_CHARACTERS = 180
const ASCII_CONTROL_END = 0x1f
const ASCII_DELETE = 0x7f

export async function getS3ConfigForAccount(accountId: string, userId?: string) {
  const owner = userId === undefined || userId === '' ? {} : {
    userId,
    connectedAccount: { userId, provider: 's3', status: 'connected' },
  }
  return await prisma.s3StorageConfig.findFirstOrThrow({ where: { connectedAccountId: accountId, status: 'active', ...owner } })
}

export async function testS3Connection(config: S3BucketConfig) {
  const { client, release } = acquireS3Client(config)
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }))
  } finally {
    release()
  }
}

export type S3EtagMode = 'strong' | 'dated'

export function classifyEtagMode(etag: string | undefined): S3EtagMode {
  return isStrongEtagValue(etag) ? 'strong' : 'dated'
}

/* WHY: Some providers lose ETags after writing objects. Probe one tiny object
 * at connect time so the account record carries the observed behavior; the
 * stored mode is advisory only, generation checks stay digest-bound. */
export async function probeS3Etag(config: S3BucketConfig) {
  const { client, release } = acquireS3Client(config)
  const key = `.9drive-probe/${randomUUID()}`
  try {
    await client.send(new PutObjectCommand({ Bucket: config.bucket, Key: key, Body: '9drive-etag-probe', ContentType: 'text/plain' }))
    const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
    return { etagMode: classifyEtagMode(head.ETag), etagProbeAt: new Date() }
  } finally {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: key })).catch(() => undefined)
    release()
  }
}

function safeFileName(name: string) {
  const sanitized = Array.from(name.replace(/[\\/]+/g, '-')).filter((character) => {
    const code = character.charCodeAt(0)
    return code > ASCII_CONTROL_END && code !== ASCII_DELETE
  }).join('')
  return sanitized === '' ? 'file' : sanitized
}

type S3ObjectKeyOptions = { userId: string; fileId: string; fileName: string }

export function buildS3ObjectKey(config: Pick<S3Config, 'prefix'>, { userId, fileId, fileName }: S3ObjectKeyOptions) {
  const parent = `${config.prefix.replace(/^\/+|\/+$/g, '')}/${userId}/${fileId}/`
  // WHY: File.providerFileId is VARCHAR(191), which counts Unicode characters rather than UTF-16 units.
  const nameLimit = MAX_PROVIDER_FILE_ID_CHARACTERS - Array.from(parent).length
  if (nameLimit < 1) throw new Error('The S3 key prefix is too long.')
  return parent + Array.from(safeFileName(fileName)).slice(0, Math.min(nameLimit, MAX_FILE_NAME_CHARACTERS)).join('')
}

function pageUsage(page: { Key?: string; Size?: number }[], held?: ReadonlySet<string>) {
  let bytes = ZERO_BYTES
  for (const object of page) {
    if (object.Key === undefined || !held?.has(object.Key)) bytes += BigInt(object.Size ?? 0)
  }
  return bytes
}

function throwIfAborted(abortSignal?: AbortSignal) {
  if (abortSignal?.aborted) throw abortSignal.reason ?? new Error('S3 quota scan aborted')
}

function nextPage(response: { NextContinuationToken?: string; IsTruncated?: boolean }, previous?: string) {
  const next = response.NextContinuationToken
  if ((response.IsTruncated && (next === undefined || next === '')) || (next !== undefined && next === previous)) throw new Error('Invalid storage pagination')
  return next
}

async function checkQuotaHoldSnapshot({ accountId, held, abortSignal }: {
  accountId?: string; held?: Set<string>; abortSignal?: AbortSignal
}) {
  throwIfAborted(abortSignal)
  if (accountId === undefined || held === undefined) return
  const current = await loadQuotaHoldKeys(accountId)
  if (!sameQuotaHoldKeys(held, current)) throw new QuotaHoldSnapshotChangedError()
  throwIfAborted(abortSignal)
}

export async function measureS3Quota(config: S3BucketConfig & Pick<S3Config, 'quotaBytes'>, { accountId, abortSignal }: { accountId?: string; abortSignal?: AbortSignal } = {}) {
  const { client, release } = acquireS3Client(config)
  let usedBytes = ZERO_BYTES
  let held: Set<string> | undefined
  try {
    let continuationToken: string | undefined
    do {
      throwIfAborted(abortSignal)
      const response = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, ContinuationToken: continuationToken }), { abortSignal })
      throwIfAborted(abortSignal)
      const contents = response.Contents ?? []
      // WHY: Load the hold set once per scan instead of rescanning active uploads on every page;
      // WHY: the end-of-scan comparison rejects the snapshot if holds or publication changed.
      if (accountId !== undefined && held === undefined && contents.some(({ Key }) => Key !== undefined))
        held = await loadQuotaHoldKeys(accountId)
      usedBytes += pageUsage(contents, held)
      continuationToken = nextPage(response, continuationToken)
    } while (continuationToken !== undefined && continuationToken !== '')
    await checkQuotaHoldSnapshot({ accountId, held, abortSignal })
  } finally {
    release()
  }

  return {
    totalBytes: config.quotaBytes,
    usedBytes,
    availableBytes: config.quotaBytes === null ? null : config.quotaBytes - usedBytes,
    lastSyncedAt: new Date(),
  }
}

export async function syncS3Quota(accountId: string, abortSignal?: AbortSignal) {
  const config = await getS3ConfigForAccount(accountId)
  const where = { connectedAccountId: accountId }
  const before = await prisma.storageAccount.findUnique({ where })
  const quota = await measureS3Quota(config, { accountId, abortSignal })
  if (before) {
    /* WHY: Do not replace newer accounting with a LIST that started before another
       upload committed. Check counters as well as updatedAt (millisecond precision). */
    const changed = await prisma.storageAccount.updateMany({
      where: { ...where, updatedAt: before.updatedAt, totalBytes: before.totalBytes, usedBytes: before.usedBytes, availableBytes: before.availableBytes },
      data: quota,
    })
    if (!changed.count) await requestQuotaRefresh(prisma, accountId)
    return await prisma.storageAccount.findUniqueOrThrow({ where })
  }
  return await prisma.storageAccount.upsert({
    where,
    create: { connectedAccountId: accountId, ...quota },
    update: {},
  })
}
