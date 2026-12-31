import { GetObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import type { File } from '@prisma/client'
import { mediaConfig } from '../../config/media.js'
import { acquireS3Client, getS3ConfigForAccount } from '../s3/s3.service.js'

export const DEFAULT_DIRECT_PLAYBACK_TTL_SECONDS = 300
export const MAX_DIRECT_PLAYBACK_TTL_SECONDS = 900
const DIRECT_HEAD_TIMEOUT_MS = 10_000
const AMZ_DATE_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
const directExpirySecondMs = 1_000
const monthIndexOffset = 1

type TrustedEndpoint = { hostname: string; port: string }
export type DirectPlayback = { url: string; expiresAt: number }
export type DirectPlaybackOptions = { signal?: AbortSignal }

function createDirectHeadDeadline(signal?: AbortSignal) {
  const controller = new AbortController()
  let cleanupAbort: () => void = () => undefined
  if (signal !== undefined) {
    const source = signal
    if (source.aborted) {
      controller.abort(source.reason)
      return { signal: controller.signal, dispose: () => undefined }
    }
    const onAbort = () => controller.abort(source.reason ?? new Error('Direct playback inspection was cancelled.'))
    source.addEventListener('abort', onAbort, { once: true })
    cleanupAbort = () => source.removeEventListener('abort', onAbort)
  }
  const timer = setTimeout(() => controller.abort(new Error('Direct playback inspection timed out.')), DIRECT_HEAD_TIMEOUT_MS)
  timer.unref()
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      cleanupAbort()
    },
  }
}

function parseAmzDate(value: string | null): number | undefined {
  if (value === null) return undefined
  const match = AMZ_DATE_PATTERN.exec(value)
  if (match === null) return undefined
  const [, year, month, day, hour, minute, second] = match
  const parsed = Date.UTC(
    Number(year), Number(month) - monthIndexOffset, Number(day),
    Number(hour), Number(minute), Number(second),
  )
  return Number.isFinite(parsed) ? parsed : undefined
}

function signedExpiry({ url, expiresIn, issuedAt }: { url: URL; expiresIn: number; issuedAt: number }): number {
  const expires = Number(url.searchParams.get('X-Amz-Expires') ?? url.searchParams.get('X-Goog-Expires'))
  const signedAt = parseAmzDate(url.searchParams.get('X-Amz-Date') ?? url.searchParams.get('X-Goog-Date'))
  if (signedAt !== undefined && Number.isFinite(expires) && expires > 0) {
    return signedAt + expires * directExpirySecondMs
  }
  return issuedAt + expiresIn * directExpirySecondMs
}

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
  signal?: AbortSignal
}

async function signPlaybackUrl(key: string, { config, expiresIn, trust, signal }: SigningOptions): Promise<DirectPlayback | undefined> {
  const deadline = createDirectHeadDeadline(signal)
  const issuedAt = Date.now()
  try {
    const { client, release } = acquireS3Client(config)
    try {
      deadline.signal.throwIfAborted()
      // WHY: Chrome aborts demuxing when a provider returns ETag "" across range reads,
      // WHY: so fail closed to the HLS/proxy path instead of a Direct stream that cannot play.
      const head = await client.send(
        new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
        { abortSignal: deadline.signal },
      )
      deadline.signal.throwIfAborted()
      if (head.ETag === undefined || head.ETag === '' || head.ETag === '""') return undefined
      const signed = await getSignedUrl(
        client,
        new GetObjectCommand({ Bucket: config.bucket, Key: key, ResponseCacheControl: 'private, no-store' }),
        { expiresIn },
      )
      const url = parseHttpsUrl(signed)
      if (!url || !isTrustedHost(url, trust)) return undefined
      return { url: url.href, expiresAt: signedExpiry({ url, expiresIn, issuedAt }) }
    } finally {
      release()
    }
  } finally {
    deadline.dispose()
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
export async function directPlayback(file: File, options: DirectPlaybackOptions = {}): Promise<DirectPlayback | undefined> {
  try {
    options.signal?.throwIfAborted()
    if (!isEligibleVideo(file)) return undefined

    const expiresIn = parseExpiry(mediaConfig.playbackTtlSeconds)
    if (expiresIn === undefined) return undefined

    const target = await playbackTarget(file)
    if (!target) return undefined
    options.signal?.throwIfAborted()
    return await signPlaybackUrl(file.providerFileId, { ...target, expiresIn, signal: options.signal })
  } catch {
    // WHY: Fail closed without logging signed URLs, credentials or provider errors.
    return undefined
  }
}

export async function directPlaybackUrl(file: File, options: DirectPlaybackOptions = {}): Promise<string | undefined> {
  return (await directPlayback(file, options))?.url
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
