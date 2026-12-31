import { randomUUID } from 'node:crypto'
import type { Request } from 'express'
import { requestCallback } from '../../middleware/express-callback.js'

/* WHY: In-memory operations telemetry is hard-bounded. Counters only ever grow, the retained error
   ring never exceeds MAX_RECENT_ERRORS entries, and nothing stored ever contains a raw URL, query
   string, header, body, token, secret, file name, or account identity. */

const MILLISECONDS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_STALE_WINDOW = 15
const MAX_ROUTE_PATTERN_LENGTH = 128
const SERVER_ERROR_MIN_STATUS = 500
export const MAX_RECENT_ERRORS = 50
export const STALE_AFTER_MS =
  MINUTES_PER_STALE_WINDOW * SECONDS_PER_MINUTE * MILLISECONDS_PER_SECOND

export type RecentError = {
  at: string
  method: string
  route: string
  status: number
  requestId: string
  /* WHY: Allowlisted descriptor only (error name + stable code), never the
   * raw message, which may embed signed URLs or provider data. */
  error?: string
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

/* WHY: Request ids and per-request flags live in WeakMaps/WeakSets keyed by the request object, so
   they never collide with or leak through route handlers or payloads that spread `req`. */
const requestIds = new WeakMap<Request, string>()
const observedRequests = new WeakSet<Request>()
const errorRecordedRequests = new WeakSet<Request>()

const startedAt = Date.now()
let requests = 0
let errors = 0
const recentErrors: RecentError[] = []

/* DESIGN: randomUUID is the default id source; it is injectable so the ops tests can assert exact
   error records without depending on generated values. */
let newRequestId: () => string = () => randomUUID()

export function setRequestIdGenerator(generator: (() => string) | null) {
  newRequestId = generator ?? (() => randomUUID())
}

export function getRequestId(req: Request): string | undefined {
  return requestIds.get(req)
}

export function getOperationsSnapshot(now = Date.now()): OperationsSnapshot {
  return {
    uptimeSeconds: Math.max(0, Math.floor((now - startedAt) / MILLISECONDS_PER_SECOND)),
    requests,
    errors,
    recentErrors: [...recentErrors],
  }
}

/* DESIGN: Test-only seam: tests within a Bun test file share a process, so counters must be resettable
   between cases. Production code never calls this. */
export function resetOperationsForTests() {
  requests = 0
  errors = 0
  recentErrors.length = 0
}

function sanitizeRoutePattern(route: unknown): string {
  /* WHY: Only the matched Express route *pattern* (`/files/:id`) is recorded. The raw URL/path is
     never used: concrete paths can embed ids, share or preview tokens, and file names. With no
     matched route the entry stays generic. */
  return typeof route === 'string' && route.length > 0 ? truncate(route) : 'unknown route'
}

function truncate(value: string): string {
  return value.length > MAX_ROUTE_PATTERN_LENGTH ? value.slice(0, MAX_ROUTE_PATTERN_LENGTH) : value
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

/* WHY: Response `finish` is the single counting point, so a request can never be counted twice —
   the observer is also idempotent if it is ever mounted twice, and it defers to the error
   middleware for errors that middleware already recorded (see recordServerError), so an unhandled
   error is never double-counted. */
export const observeRequests = requestCallback(([req, res, next]) => {
  if (observedRequests.has(req)) return next()
  observedRequests.add(req)

  const requestId = newRequestId()
  requestIds.set(req, requestId)
  res.setHeader('x-request-id', requestId)

  let counted = false
  res.on('finish', () => {
    if (counted) return
    counted = true
    requests += 1
    if (res.statusCode >= SERVER_ERROR_MIN_STATUS && !errorRecordedRequests.has(req)) {
      errorRecordedRequests.add(req)
      errors += 1
      pushRecent({
        at: new Date().toISOString(),
        method: sanitizeMethod(req.method),
        route: sanitizeRoutePattern(readRoutePattern(req)),
        status: res.statusCode,
        requestId,
      })
    }
  })

  return next()
})

/* WHY: Records a server error that the error middleware is about to answer, so /system/health can
   show it without the middleware logging it twice. Client errors (HttpError, validation,
   body-parser 4xx, P2025) return before this point and are never recorded. Recording is idempotent
   per request: the observer's finish handler sees the flag and does not count it again. */
export function recordServerError(entry: Omit<RecentError, 'requestId'>, req: Request) {
  if (errorRecordedRequests.has(req)) return
  errorRecordedRequests.add(req)
  errors += 1
  pushRecent({ ...entry, requestId: getRequestId(req) ?? 'unknown' })
}

function readRoutePattern(req: Request): unknown {
  const route: unknown = req.route
  if (typeof route !== 'object' || route === null || !('path' in route)) return undefined
  return route.path
}

const MAX_ERROR_CODE_LENGTH = 32

function describeError(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'unknown'
  const name = error instanceof Error && error.name ? error.name : 'Error'
  const code = (error as { code?: unknown }).code
  const label = typeof code === 'string' && code.length > 0 && code.length <= MAX_ERROR_CODE_LENGTH ? `${name}:${code}` : name
  return truncate(label)
}

export function recordUnhandledError(req: Request, { status, error }: { status: number; error?: unknown }) {
  recordServerError(
    {
      at: new Date().toISOString(),
      method: sanitizeMethod(req.method),
      route: sanitizeRoutePattern(readRoutePattern(req)),
      status,
      ...(error !== undefined ? { error: describeError(error) } : {}),
    },
    req,
  )
}

/* WHY: Storage health is derived only from fields already persisted on the account: `status`,
   `lastError`, and the linked StorageAccount's `lastSyncedAt`. Providers are never contacted (no
   Google calls, no S3 LIST) and accounts are never enumerated — the caller supplies aggregate
   counts. */
export function summarizeStorageHealth(
  rows: readonly StorageHealthRow[],
  now = Date.now(),
): StorageHealthSummary {
  const staleBefore = now - STALE_AFTER_MS
  let connected = 0
  let unhealthy = 0
  let stale = 0
  for (const row of rows) {
    if (row.status !== 'connected') continue
    connected += 1
    const isStale = isStorageSyncStale(row, staleBefore)
    const hasError = (row.lastError?.length ?? 0) > 0
    if (hasError || isStale) stale += 1
    if (hasError && isStale) unhealthy += 1
  }
  return { connected, unhealthy, stale }
}

type StorageHealthRow = {
  status: string
  lastError: string | null
  storageAccount: { lastSyncedAt: Date | null } | null
}

function isStorageSyncStale(row: StorageHealthRow, staleBefore: number) {
  const syncedAt = row.storageAccount?.lastSyncedAt
  return syncedAt == null || syncedAt.getTime() < staleBefore
}
