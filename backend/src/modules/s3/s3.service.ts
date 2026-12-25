import { DeleteObjectCommand, GetObjectCommand, HeadBucketCommand, ListObjectsV2Command, S3Client, S3ServiceException } from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import type { ConnectedAccount, File, S3StorageConfig } from '@prisma/client'
import type { Response } from 'express'
import type { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { prisma } from '../../config/prisma.js'
import { contentDisposition } from '../../utils/content-disposition.js'
import { decryptText } from '../../utils/crypto.js'
import { HttpError } from '../../utils/http-error.js'

type S3Config = S3StorageConfig
type S3ConnectionConfig = Pick<S3Config, 'region' | 'endpoint' | 'forcePathStyle' | 'accessKeyIdEncrypted' | 'secretAccessKeyEncrypted'>
type S3BucketConfig = S3ConnectionConfig & Pick<S3Config, 'bucket'>
type FileWithAccount = File & { connectedAccount: ConnectedAccount }
type StreamOptions = { disposition?: 'inline' | 'attachment' }

export const MAX_POOLED_S3_CLIENTS = 32
export const S3_CLIENT_IDLE_TTL_MS = 60_000

type S3ClientReleaseOptions = { retire: boolean }
export type AcquiredS3Client = {
  client: S3Client
  release: (options?: S3ClientReleaseOptions) => void
}

type PooledS3Client = {
  key: string
  client: S3Client
  refs: number
  idleSince: number | null
  idleTimer: ReturnType<typeof setTimeout> | null
  dirty: boolean
  dead: boolean
  destroyed: boolean
}

const s3ClientPool = new Map<string, PooledS3Client>()

function resolveS3Connection(config: S3ConnectionConfig, options?: { maxAttempts?: number }) {
  const accessKeyId = decryptText(config.accessKeyIdEncrypted)
  const secretAccessKey = decryptText(config.secretAccessKeyEncrypted)
  const endpoint = config.endpoint ?? undefined
  const forcePathStyle = config.forcePathStyle || Boolean(endpoint)
  // Key reuse on the decrypted credentials (via a fingerprint, never the
  // plaintext) so separately stored ciphertexts of the same credentials
  // still share one client, while any credential change gets a fresh one.
  const credentialFingerprint = createHash('sha256').update(accessKeyId).update('\0').update(secretAccessKey).digest('hex')
  return {
    key: [credentialFingerprint, config.region, endpoint ?? '', forcePathStyle ? 'path-style' : 'virtual-hosted', options?.maxAttempts ?? ''].join('\0'),
    clientConfig: {
      region: config.region,
      maxAttempts: options?.maxAttempts,
      requestChecksumCalculation: 'WHEN_REQUIRED' as const,
      endpoint,
      forcePathStyle,
      credentials: { accessKeyId, secretAccessKey },
    },
  }
}

export function createS3Client(config: S3ConnectionConfig, options?: { maxAttempts?: number }) {
  return new S3Client(resolveS3Connection(config, options).clientConfig)
}

function isRetirableS3Error(error: unknown) {
  // A provider HTTP response (any status) leaves the client usable; a failed
  // send without one is a transport/abort failure, so retire that client.
  if (!error || typeof error !== 'object') return true
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode
  return typeof status !== 'number'
}

function markPooledClientDead(entry: PooledS3Client) {
  entry.dead = true
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null }
  if (s3ClientPool.get(entry.key) === entry) s3ClientPool.delete(entry.key)
}

function destroyPooledClient(entry: PooledS3Client) {
  if (entry.destroyed) return
  entry.destroyed = true
  markPooledClientDead(entry)
  try { Reflect.apply(S3Client.prototype.destroy, entry.client, []) } catch { /* already gone */ }
}

function sweepExpiredS3Clients(now = Date.now()) {
  for (const entry of [...s3ClientPool.values()]) {
    if (entry.refs === 0 && (entry.dead || (entry.idleSince !== null && now - entry.idleSince >= S3_CLIENT_IDLE_TTL_MS))) {
      destroyPooledClient(entry)
    }
  }
}

function enforcePooledIdleLimit() {
  // Map order is least-recently-used first (entries move to the end on
  // acquire and on release-to-idle); in-use clients are never evicted.
  let excess = [...s3ClientPool.values()].filter(entry => entry.refs === 0 && !entry.dead && !entry.destroyed).length - MAX_POOLED_S3_CLIENTS
  if (excess <= 0) return
  for (const entry of [...s3ClientPool.values()]) {
    if (excess <= 0) break
    if (entry.refs === 0 && !entry.dead && !entry.destroyed) { destroyPooledClient(entry); excess-- }
  }
}

function scheduleIdleEviction(entry: PooledS3Client) {
  if (entry.idleTimer) clearTimeout(entry.idleTimer)
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null
    if (entry.refs === 0 && !entry.destroyed && entry.idleSince !== null && Date.now() - entry.idleSince >= S3_CLIENT_IDLE_TTL_MS) {
      destroyPooledClient(entry)
    }
  }, S3_CLIENT_IDLE_TTL_MS)
  entry.idleTimer.unref?.()
}

function releasePooledClient(entry: PooledS3Client, options?: S3ClientReleaseOptions) {
  if (entry.refs > 0) entry.refs--
  if (options?.retire || entry.dirty) markPooledClientDead(entry)
  if (entry.refs > 0) return
  if (entry.dead || entry.destroyed) { destroyPooledClient(entry); return }
  entry.idleSince = Date.now()
  s3ClientPool.delete(entry.key)
  s3ClientPool.set(entry.key, entry)
  scheduleIdleEviction(entry)
  enforcePooledIdleLimit()
}

function wrapPooledClient(entry: PooledS3Client) {
  const client = entry.client
  client.send = (async (...args: unknown[]) => {
    try {
      return await Reflect.apply(S3Client.prototype.send, client, args)
    } catch (error) {
      if (isRetirableS3Error(error)) {
        entry.dirty = true
        markPooledClientDead(entry)
      }
      throw error
    }
  }) as S3Client['send']
  client.destroy = () => {
    markPooledClientDead(entry)
    if (!entry.refs) destroyPooledClient(entry)
  }
}

/**
 * Acquire a pooled S3 client for the exact credentials/endpoint/retry config
 * (same arguments as {@link createS3Client}). The same client is shared while
 * leased and kept for reuse once idle, bounded to {@link MAX_POOLED_S3_CLIENTS}
 * idle clients with an idle TTL. Callers must release exactly the lease they
 * acquired (release is idempotent); never call `client.destroy()` on a pooled
 * client unless retiring it for everyone. Pass `{ retire: true }` to `release()`
 * to destroy instead of reusing the client;
 * clients whose send fails without an HTTP response are retired automatically.
 */
export function acquireS3Client(config: S3ConnectionConfig, options?: { maxAttempts?: number }): AcquiredS3Client {
  sweepExpiredS3Clients()
  const resolved = resolveS3Connection(config, options)
  let entry = s3ClientPool.get(resolved.key)
  if (entry?.dead || entry?.destroyed) entry = undefined
  if (!entry) {
    entry = {
      key: resolved.key,
      client: new S3Client(resolved.clientConfig),
      refs: 0,
      idleSince: null,
      idleTimer: null,
      dirty: false,
      dead: false,
      destroyed: false,
    }
    wrapPooledClient(entry)
    s3ClientPool.set(entry.key, entry)
  } else {
    s3ClientPool.delete(entry.key)
    s3ClientPool.set(entry.key, entry)
  }
  entry.refs++
  entry.idleSince = null
  if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null }
  let released = false
  return {
    client: entry.client,
    release: releaseOptions => {
      if (released) return
      released = true
      releasePooledClient(entry, releaseOptions)
    },
  }
}

export async function getS3ConfigForAccount(accountId: string, userId?: string) {
  return prisma.s3StorageConfig.findFirstOrThrow({ where: { connectedAccountId: accountId, status: 'active', ...(userId ? { userId } : {}) } })
}

export async function testS3Connection(config: S3BucketConfig) {
  const { client, release } = acquireS3Client(config)
  try {
    await client.send(new HeadBucketCommand({ Bucket: config.bucket }))
  } finally {
    release()
  }
}

function safeFileName(name: string) {
  return name.replace(/[\\/]+/g, '-').replace(/[\u0000-\u001f\u007f]+/g, '') || 'file'
}

export function buildS3ObjectKey(config: Pick<S3Config, 'prefix'>, userId: string, fileId: string, fileName: string) {
  const parent = `${config.prefix.replace(/^\/+|\/+$/g, '')}/${userId}/${fileId}/`
  // File.providerFileId is VARCHAR(191), which counts Unicode characters rather than UTF-16 units.
  const nameLimit = 191 - Array.from(parent).length
  if (nameLimit < 1) throw new Error('The S3 key prefix is too long.')
  return parent + Array.from(safeFileName(fileName)).slice(0, Math.min(nameLimit, 180)).join('')
}

export async function uploadS3Object(config: S3Config, key: string, body: NodeJS.ReadableStream, mimeType: string) {
  const { client, release } = acquireS3Client(config)
  try {
    await new Upload({
      client,
      params: { Bucket: config.bucket, Key: key, Body: body as Readable, ContentType: mimeType },
    }).done()
  } finally {
    release()
  }
}

export async function deleteS3Object(file: FileWithAccount) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  const { client, release } = acquireS3Client(config)
  try {
    await client.send(new DeleteObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }))
  } finally {
    release()
  }
}

export async function measureS3Quota(config: S3BucketConfig & Pick<S3Config, 'quotaBytes'>) {
  const { client, release } = acquireS3Client(config)
  let usedBytes = 0n
  try {
    let continuationToken: string | undefined
    do {
      const response = await client.send(new ListObjectsV2Command({ Bucket: config.bucket, ContinuationToken: continuationToken }))
      for (const object of response.Contents ?? []) usedBytes += BigInt(object.Size ?? 0)
      continuationToken = response.NextContinuationToken
    } while (continuationToken)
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

export async function syncS3Quota(accountId: string) {
  const config = await getS3ConfigForAccount(accountId)
  const where = { connectedAccountId: accountId }
  const before = config.quotaBytes === null ? null : await prisma.storageAccount.findUnique({ where })
  const quota = await measureS3Quota(config)
  if (config.quotaBytes !== null && before) {
    // Do not replace newer accounting with a LIST that started before another
    // upload committed. Check counters as well as updatedAt (millisecond precision).
    await prisma.storageAccount.updateMany({
      where: { ...where, updatedAt: before.updatedAt, totalBytes: before.totalBytes, usedBytes: before.usedBytes, availableBytes: before.availableBytes },
      data: quota,
    })
    return prisma.storageAccount.findUniqueOrThrow({ where })
  }
  return prisma.storageAccount.upsert({
    where,
    create: { connectedAccountId: accountId, ...quota },
    update: config.quotaBytes === null ? quota : {},
  })
}

export async function streamS3File(file: FileWithAccount, range: string | undefined, res: Response, options: StreamOptions = {}) {
  const config = await getS3ConfigForAccount(file.connectedAccountId)
  if (res.destroyed) return
  const { client, release } = acquireS3Client(config)
  const abort = new AbortController()
  const onClose = () => { if (!res.writableFinished) abort.abort() }
  res.once('close', onClose)

  try {
    const response = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId, Range: range }), { abortSignal: abort.signal })
    const body = response.Body as Readable | undefined
    if (res.destroyed) {
      body?.destroy()
      return
    }
    if (response.$metadata.httpStatusCode === 206 && !response.ContentRange) {
      body?.destroy()
      throw new HttpError(502, 'S3_INVALID_RANGE_RESPONSE', 'The storage provider omitted the content range.')
    }

    // Filen can send HTTP 200 for a partial body with Content-Range.
    res.status(response.ContentRange ? 206 : 200)
    res.setHeader('Content-Type', response.ContentType ?? file.mimeType)
    res.setHeader('Accept-Ranges', 'bytes')
    if (options.disposition) res.setHeader('Content-Disposition', contentDisposition(options.disposition, file.name))
    if (response.ContentLength !== undefined) res.setHeader('Content-Length', response.ContentLength.toString())
    if (response.ContentRange) res.setHeader('Content-Range', response.ContentRange)

    if (!body) {
      res.end()
      return
    }
    await pipeline(body, res)
  } catch (error) {
    if (abort.signal.aborted && error instanceof Error && (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')) return
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 416) {
      if (!res.headersSent) res.setHeader('Content-Range', `bytes */${file.sizeBytes}`)
      throw new HttpError(416, 'S3_RANGE_NOT_SATISFIABLE', 'The requested range is not satisfiable.')
    }
    throw error
  } finally {
    res.off('close', onClose)
    release()
  }
}
