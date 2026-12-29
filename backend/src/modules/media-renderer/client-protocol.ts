import { isIPv4 } from 'node:net'
import { HTTP } from '../../utils/http-status.js'
import { MediaWorkerError, type MediaClaim } from './types.js'

export const DEFAULT_MEDIA_API = 'http://backend:4000/worker/v2/media'
const DEFAULT_MEDIA_ENDPOINT = new URL(DEFAULT_MEDIA_API)
const LEASE_REJECTION_STATUSES = new Set<number>([
  HTTP.UNAUTHORIZED,
  HTTP.FORBIDDEN,
  HTTP.NOT_FOUND,
  HTTP.CONFLICT,
  HTTP.GONE,
])
const HEADER_CREDENTIAL = /^[!-~]{1,512}$/
const MAX_MIME_LENGTH = 128

function isAllowedCleartext(url: URL) {
  if (url.protocol !== 'http:') return false
  // WHY: Preserve the default private Compose link; only loopback may use other cleartext endpoints.
  return (
    url.href.replace(/\/+$/, '') === DEFAULT_MEDIA_ENDPOINT.href ||
    url.hostname === 'localhost' ||
    url.hostname === '[::1]' ||
    (isIPv4(url.hostname) && url.hostname.startsWith('127.'))
  )
}

export function workerBase(base: string, token: string) {
  try {
    const url = new URL(base)
    const secure = url.protocol === 'https:' || isAllowedCleartext(url)
    if (
      secure &&
      !url.username &&
      !url.password &&
      !url.href.includes('?') &&
      !url.href.includes('#') &&
      HEADER_CREDENTIAL.test(token)
    ) {
      return url.href.replace(/\/+$/, '')
    }
  } catch {
    // WHY: URL parse failures can carry the raw credential-bearing input.
  }
  throw new Error('Invalid media worker configuration')
}

export function responseFailure(
  status: number,
  options: { code: 'INPUT_UNAVAILABLE' | 'RESULT_FAILED'; leased: boolean },
) {
  return new MediaWorkerError(
    options.leased && LEASE_REJECTION_STATUSES.has(status) ? 'LEASE_LOST' : options.code,
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isClaimIdentity(job: Record<string, unknown>) {
  return (
    typeof job.id === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(job.id) &&
    typeof job.leaseToken === 'string' &&
    HEADER_CREDENTIAL.test(job.leaseToken)
  )
}

export function isLeaseExpiry(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

function isClaimSource(job: Record<string, unknown>) {
  return (
    typeof job.task === 'string' &&
    typeof job.mimeType === 'string' &&
    job.mimeType.length <= MAX_MIME_LENGTH &&
    typeof job.sizeBytes === 'string' &&
    Number.isInteger(job.profileVersion)
  )
}

export function claimFrom(value: unknown): MediaClaim | null {
  if (!isRecord(value)) throw new MediaWorkerError('INVALID_JOB')
  const { job } = value
  if (job === null) return null
  if (
    !isRecord(job) ||
    !isClaimIdentity(job) ||
    !isClaimSource(job) ||
    !isLeaseExpiry(job.leaseExpiresAt)
  ) {
    throw new MediaWorkerError('INVALID_JOB')
  }
  const { leaseToken, leaseExpiresAt, ...details } = job
  return { ...details, lease: leaseToken, expiresAt: leaseExpiresAt } as MediaClaim
}

export function renewedExpiry(value: unknown): string {
  if (!isRecord(value) || !isLeaseExpiry(value.expiresAt)) throw new MediaWorkerError('LEASE_LOST')
  return value.expiresAt
}
