import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import { mediaConfig } from '../../config/media.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

export const DEFAULT_DIRECT_PLAYBACK_TTL_SECONDS = 300
export const MAX_DIRECT_PLAYBACK_TTL_SECONDS = 900

type TrustedEndpoint = { hostname: string; port: string }

function normalizeHostname(hostname: string) {
  return hostname.toLowerCase().replace(/\.$/, '')
}

function parseHttpsUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return undefined
    return url
  } catch {
    return undefined
  }
}

function parseEndpoint(value: string): URL | undefined {
  const url = parseHttpsUrl(value)
  if (url?.search !== '' || url.hash !== '') return undefined
  return url
}

function parseTrustedEndpoint(value: string): TrustedEndpoint | undefined {
  const url = parseEndpoint(value)
  if (url?.pathname !== '/') return undefined
  return { hostname: normalizeHostname(url.hostname), port: url.port }
}

// WHY: Reject the whole allowlist if any entry is malformed so a typo cannot enable direct delivery.
function parseAllowlist(raw: string | undefined): TrustedEndpoint[] | undefined {
  if (raw === undefined) return undefined
  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
  if (entries.length === 0) return undefined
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

type EndpointTrust = { bucket: string; allowlist: readonly TrustedEndpoint[] }

function isTrustedHost(url: URL, { bucket, allowlist }: EndpointTrust) {
  const hostname = normalizeHostname(url.hostname)
  return allowlist.some(
    (allowed) =>
      url.port === allowed.port &&
      (hostname === allowed.hostname ||
        hostname === `${normalizeHostname(bucket)}.${allowed.hostname}`),
  )
}

function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function hasAvailableS3Object(file: Partial<File>): boolean {
  return (
    file.provider === 's3' &&
    isNonemptyString(file.connectedAccountId) &&
    isNonemptyString(file.providerFileId) &&
    (file.status === undefined || file.status === 'active') &&
    file.pendingSha256 == null && file.deletedAt == null
  )
}

function isEligibleVideo(value: unknown) {
  if (value === null || typeof value !== 'object') return false
  const file = value as Partial<File>
  return (
    hasAvailableS3Object(file) &&
    typeof file.mimeType === 'string' &&
    file.mimeType.split(';', 1)[0].trim().toLowerCase().startsWith('video/')
  )
}

type SigningOptions = {
  config: NonNullable<Awaited<ReturnType<typeof getS3ConfigForAccount>>>
  expiresIn: number
  trust: EndpointTrust
}

async function signPlaybackUrl(key: string, { config, expiresIn, trust }: SigningOptions) {
  const { client, release } = acquireS3Client(config)
  try {
    // WHY: Chrome aborts demuxing when a provider returns ETag "" across range reads,
    // WHY: so fail closed to the HLS/proxy path instead of a Direct stream that cannot play.
    const head = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
    if (head.ETag === undefined || head.ETag === '' || head.ETag === '""') return undefined
    const signed = await getSignedUrl(
      client,
      new GetObjectCommand({ Bucket: config.bucket, Key: key, ResponseCacheControl: 'private, no-store' }),
      { expiresIn },
    )
    const url = parseHttpsUrl(signed)
    return url && isTrustedHost(url, trust) ? url.href : undefined
  } finally {
    release()
  }
}

function isAllowedEndpoint(value: string, trust: EndpointTrust) {
  if (value === '') return true
  const endpoint = parseEndpoint(value)
  return endpoint !== undefined && isTrustedHost(endpoint, trust)
}

function registeredEndpoint(value: string | null | undefined) {
  const endpoint = parseEndpoint(value ?? '')
  return endpoint && [{ hostname: normalizeHostname(endpoint.hostname), port: endpoint.port }]
}

// DESIGN: Only for already-authorized private videos. The preview route can issue a fresh signed redirect.
export async function directPlaybackUrl(file: File): Promise<string | undefined> {
  try {
    if (!isEligibleVideo(file)) return undefined

    const expiresIn = parseExpiry(mediaConfig.playbackTtlSeconds)
    if (expiresIn === undefined) return undefined

    const target = await playbackTarget(file)
    if (!target) return undefined
    return await signPlaybackUrl(file.providerFileId, { ...target, expiresIn })
  } catch {
    // WHY: Fail closed without logging signed URLs, credentials or provider errors.
    return undefined
  }
}

async function playbackTarget(file: File) {
  const restriction = mediaConfig.playbackEndpoints?.trim()
  const allowed = parseAllowlist(restriction)
  if (isNonemptyString(restriction) && !allowed) return undefined
  const config = await getS3ConfigForAccount(file.connectedAccountId, file.userId)
  if (!isNonemptyString(config.bucket)) return undefined
  const allowlist = allowed ?? registeredEndpoint(config.endpoint)
  if (!allowlist) return undefined
  const trust = { bucket: config.bucket, allowlist }
  if (!isAllowedEndpoint(config.endpoint ?? '', trust)) return undefined
  return { config, trust }
}
