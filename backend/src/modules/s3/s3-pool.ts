import { createHash } from 'node:crypto'
import { S3Client } from '@aws-sdk/client-s3'
import type { S3StorageConfig } from '@prisma/client'
import { decryptText } from '../../utils/crypto.js'

export type S3Config = S3StorageConfig
type S3ConnectionConfig = Pick<S3Config, 'region' | 'endpoint' | 'forcePathStyle' | 'accessKeyIdEncrypted' | 'secretAccessKeyEncrypted'>
export type S3BucketConfig = S3ConnectionConfig & Pick<S3Config, 'bucket'>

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
  /* WHY: Fingerprint decrypted credentials, never store them in the pool key.
     Re-encryption can then reuse a client, but a credential change cannot. */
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
  // WHY: Any provider HTTP response leaves the connection reusable; transport failures do not.
  if (typeof error !== 'object' || error === null || !('$metadata' in error)) return true
  const metadata = error.$metadata
  return typeof metadata !== 'object' || metadata === null || !('httpStatusCode' in metadata) || typeof metadata.httpStatusCode !== 'number'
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
  try {
    S3Client.prototype.destroy.call(entry.client)
  } catch {
    // WHY: A closed transport may already be gone; retirement must stay idempotent.
    return
  }
}

function sweepExpiredS3Clients(now = Date.now()) {
  for (const entry of [...s3ClientPool.values()]) {
    if (entry.refs === 0 && (entry.dead || (entry.idleSince !== null && now - entry.idleSince >= S3_CLIENT_IDLE_TTL_MS))) {
      destroyPooledClient(entry)
    }
  }
}

function enforcePooledIdleLimit() {
  // DESIGN: Acquire and last release move entries to the end. Evict only idle clients, oldest first.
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
  entry.idleTimer.unref()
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
      // WHY: Resolve and bind on each call so later prototype replacements still receive the leased client.
      const result: unknown = Reflect.apply(S3Client.prototype.send.bind(client), client, args)
      return await result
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

/* DESIGN: Acquire a pooled S3 client for the exact credentials/endpoint/retry config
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
