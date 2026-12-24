import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'

// In-memory operations telemetry. Every structure here is hard-bounded:
// counters only ever grow, the retained error ring never exceeds
// MAX_RECENT_ERRORS entries, and nothing stored ever contains a raw URL,
// query string, header, body, token, secret, file name, or account identity.

export const MAX_RECENT_ERRORS = 50
export const STALE_AFTER_MS = 15 * 60_000

export type RecentError = {
  at: string
  method: string
  route: string
  status: number
  requestId: string
}

export type OperationsSnapshot = {
  uptimeSeconds: number
  requests: number
  errors: number
  recentErrors: RecentError[]
}

export type StorageHealthSummary = {
  connected: number
  unhealthy: number
  stale: number
}

// Request ids, the observer mount flag, and the per-request error flag live
// on symbol keys so they never collide with, or leak through, route handlers
// or payloads that spread `req`.
const REQUEST_ID = Symbol('operations.requestId')
const OBSERVED = Symbol('operations.observed')
const ERROR_RECORDED = Symbol('operations.errorRecorded')
type TrackedRequest = Request & {
  [REQUEST_ID]?: string
  [OBSERVED]?: boolean
  [ERROR_RECORDED]?: boolean
}

const startedAt = Date.now()
let requests = 0
let errors = 0
const recentErrors: RecentError[] = []

// randomUUID is the default id source; it is injectable so the ops tests can
// assert exact error records without depending on generated values.
let newRequestId: () => string = () => randomUUID()

export function setRequestIdGenerator(generator: (() => string) | null) {
  newRequestId = generator ?? (() => randomUUID())
}

export function getRequestId(req: Request): string | undefined {
  return (req as TrackedRequest)[REQUEST_ID]
}

export function getOperationsSnapshot(now = Date.now()): OperationsSnapshot {
  return {
    uptimeSeconds: Math.max(0, Math.floor((now - startedAt) / 1000)),
    requests,
    errors,
    recentErrors: [...recentErrors],
  }
}

// Test-only seam: node:test suites run in one process, so counters must be
// resettable between cases. Production code never calls this.
export function resetOperationsForTests() {
  requests = 0
  errors = 0
  recentErrors.length = 0
}

function sanitizeRoutePattern(route: unknown): string {
  // Only the matched Express route *pattern* (`/files/:id`) is recorded.
  // The raw URL/path is never used: concrete paths can embed ids, share or
  // preview tokens, and file names. With no matched route the entry stays
  // generic.
  return typeof route === 'string' && route ? truncate(route) : 'unknown route'
}

function truncate(value: string): string {
  return value.length > 128 ? value.slice(0, 128) : value
}

function sanitizeMethod(method: unknown): string {
  if (typeof method !== 'string') return 'UNKNOWN'
  const upper = method.toUpperCase()
  return /^[A-Z]{1,16}$/.test(upper) ? upper : 'UNKNOWN'
}

function pushRecent(entry: RecentError) {
  console.error(JSON.stringify({ event: 'http_server_error', ...entry }))
  recentErrors.unshift(entry)
  if (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.length = MAX_RECENT_ERRORS
}

// Counts one completed request and, in the same step, decides whether it is
// a server error worth retaining. Response `finish` is the single counting
// point, so a request can never be counted twice — the observer is also
// idempotent if it is ever mounted twice, and it defers to the error
// middleware for errors that middleware already recorded (see
// recordServerError), so an unhandled error is never double-counted.
export function observeRequests(req: Request, res: Response, next: NextFunction) {
  const tracked = req as TrackedRequest
  if (tracked[OBSERVED]) return next()
  tracked[OBSERVED] = true

  const requestId = newRequestId()
  tracked[REQUEST_ID] = requestId
  res.setHeader('x-request-id', requestId)

  let counted = false
  res.on('finish', () => {
    if (counted) return
    counted = true
    requests += 1
    if (res.statusCode >= 500 && !tracked[ERROR_RECORDED]) {
      tracked[ERROR_RECORDED] = true
      errors += 1
      pushRecent({
        at: new Date().toISOString(),
        method: sanitizeMethod(req.method),
        route: sanitizeRoutePattern(req.route?.path),
        status: res.statusCode,
        requestId,
      })
    }
  })

  return next()
}

// Records a server error that the error middleware is about to answer, so
// /system/health can show it without the middleware logging it twice.
// Client errors (HttpError, validation, body-parser 4xx, P2025) return before
// this point and are never recorded. Recording is idempotent per request:
// the observer's finish handler sees the flag and does not count it again.
export function recordServerError(entry: Omit<RecentError, 'requestId'>, req: Request) {
  const tracked = req as TrackedRequest
  if (tracked[ERROR_RECORDED]) return
  tracked[ERROR_RECORDED] = true
  errors += 1
  pushRecent({ ...entry, requestId: getRequestId(req) ?? 'unknown' })
}

export function recordUnhandledError(req: Request, status: number) {
  recordServerError(
    {
      at: new Date().toISOString(),
      method: sanitizeMethod(req.method),
      route: sanitizeRoutePattern(req.route?.path),
      status,
    },
    req,
  )
}

// Storage health is derived only from fields already persisted on the
// account: `status`, `lastError`, and the linked StorageAccount's
// `lastSyncedAt`. Providers are never contacted (no Google calls, no S3 LIST)
// and accounts are never enumerated — the caller supplies aggregate counts.
export function summarizeStorageHealth(
  rows: ReadonlyArray<{ status: string; lastError: string | null; storageAccount: { lastSyncedAt: Date | null } | null }>,
  now = Date.now(),
): StorageHealthSummary {
  const staleBefore = now - STALE_AFTER_MS
  let connected = 0
  let unhealthy = 0
  let stale = 0
  for (const row of rows) {
    if (row.status !== 'connected') continue
    connected += 1
    const syncedAt = row.storageAccount?.lastSyncedAt
    const isStale = !syncedAt || syncedAt.getTime() < staleBefore
    if (row.lastError || isStale) stale += 1
    if (row.lastError && isStale) unhealthy += 1
  }
  return { connected, unhealthy, stale }
}
