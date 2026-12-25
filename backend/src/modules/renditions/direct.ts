import { GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

export const DEFAULT_DIRECT_PLAYBACK_TTL_SECONDS = 300
export const MAX_DIRECT_PLAYBACK_TTL_SECONDS = 900

type TrustedEndpoint = { hostname: string; port: string }

function normalizeHostname(hostname: string) {
  return hostname.toLowerCase().replace(/\.$/, '')
}

// Allowlist entries are HTTPS origins only: no credentials, paths, query or
// fragment. A malformed entry invalidates the whole allowlist so a typo cannot
// silently widen or enable direct delivery.
function parseTrustedEndpoint(value: string): TrustedEndpoint | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return undefined
    if (url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) return undefined
    if (!url.hostname) return undefined
    return { hostname: normalizeHostname(url.hostname), port: url.port }
  } catch {
    return undefined
  }
}

function parseEndpoint(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username || url.password) return undefined
    if (url.search || url.hash || !url.hostname) return undefined
    return url
  } catch {
    return undefined
  }
}

function parseAllowlist(raw: string | undefined): TrustedEndpoint[] | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  const entries = raw.split(',').map(entry => entry.trim()).filter(Boolean)
  if (!entries.length) return undefined
  const allowed: TrustedEndpoint[] = []
  for (const entry of entries) {
    const parsed = parseTrustedEndpoint(entry)
    if (!parsed) return undefined
    allowed.push(parsed)
  }
  return allowed
}

function parseExpiry(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return DEFAULT_DIRECT_PLAYBACK_TTL_SECONDS
  if (!/^\d+$/.test(raw.trim())) return undefined
  const value = Number(raw.trim())
  if (!Number.isSafeInteger(value) || value < 1) return undefined
  return Math.min(value, MAX_DIRECT_PLAYBACK_TTL_SECONDS)
}

function isTrustedHost(hostname: string, port: string, bucket: string, allowlist: TrustedEndpoint[]) {
  const actualHostname = normalizeHostname(hostname)
  const virtualHostPrefix = `${normalizeHostname(bucket)}.`
  for (const allowed of allowlist) {
    if (port !== allowed.port) continue
    if (actualHostname === allowed.hostname) return true
    // Virtual-hosted S3 endpoints prepend the bucket to the trusted provider host.
    if (actualHostname === `${virtualHostPrefix}${allowed.hostname}`) return true
  }
  return false
}

function isEligibleVideo(file: File) {
  if (!file || typeof file !== 'object') return false
  if (file.provider !== 's3') return false
  if (typeof file.connectedAccountId !== 'string' || !file.connectedAccountId) return false
  if (typeof file.providerFileId !== 'string' || !file.providerFileId) return false
  if (file.status !== undefined && file.status !== 'active') return false
  if (file.deletedAt !== undefined && file.deletedAt !== null) return false
  if (typeof file.mimeType !== 'string') return false
  const mimeType = file.mimeType.split(';', 1)[0].trim().toLowerCase()
  return mimeType.startsWith('video/')
}

/**
 * Return a short-lived presigned S3 GET URL for an already-authorized private
 * video, or undefined when direct playback is disabled, ineligible or unsafe.
 *
 * Callers must authorize the file for the current user before calling this.
 * Never use it for public shares or unauthenticated previews: a signed URL
 * cannot be revoked and remains valid until its short expiry elapses. The
 * caller must fall back to the authenticated proxy stream when undefined is
 * returned.
 */
export async function directPlaybackUrl(file: File): Promise<string | undefined> {
  try {
    if (!isEligibleVideo(file)) return undefined
    if (process.env.S3_DIRECT_PLAYBACK_ENABLED?.trim().toLowerCase() !== 'true') return undefined

    const allowlist = parseAllowlist(process.env.S3_DIRECT_PLAYBACK_ENDPOINT_ALLOWLIST)
    if (!allowlist) return undefined
    const expiresIn = parseExpiry(process.env.S3_DIRECT_PLAYBACK_TTL_SECONDS)
    if (expiresIn === undefined) return undefined

    const config = await getS3ConfigForAccount(file.connectedAccountId)
    if (!config || typeof config.bucket !== 'string' || !config.bucket) return undefined

    if (config.endpoint) {
      const endpoint = parseEndpoint(config.endpoint)
      if (!endpoint || !isTrustedHost(endpoint.hostname, endpoint.port, config.bucket, allowlist)) return undefined
    }

    const { client, release } = acquireS3Client(config)
    try {
      const signed = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: config.bucket, Key: file.providerFileId }),
        { expiresIn },
      )
      let url: URL
      try {
        url = new URL(signed)
      } catch {
        return undefined
      }
      if (url.protocol !== 'https:' || url.username || url.password) return undefined
      if (!isTrustedHost(url.hostname, url.port, config.bucket, allowlist)) return undefined
      return url.href
    } finally {
      release()
    }
  } catch {
    // Fail closed to the authenticated proxy stream. Never log signed URLs,
    // credentials or provider error details from this path.
    return undefined
  }
}
