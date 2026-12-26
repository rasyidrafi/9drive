export type SystemHealthRecentError = {
  at: string
  method: string
  route: string
  status: number
  requestId: string
}

export type SystemHealth = {
  status: 'ok' | 'degraded'
  uptimeSeconds: number
  requests: number
  errors: number
  storageUnavailable?: true
  storage: { connected: number; unhealthy: number; stale: number }
  database: 'ok' | 'error'
  recentErrors: SystemHealthRecentError[]
}

export type SystemHealthSnapshot = {
  phase: 'idle' | 'loading' | 'success' | 'error'
  data: SystemHealth | null
  // WHY: Show fixed local copy, never a backend/server error message.
  error: string | null
  checkedAt: string | null
}

export const SYSTEM_HEALTH_ERROR = 'Could not load system health. Try again.'
export const SYSTEM_HEALTH_INVALID_ERROR = 'System health returned unexpected data. Try again.'
export const SYSTEM_HEALTH_MAX_RECENT_ERRORS = 10

const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID = /^[0-9a-f]{12,}$/i
const NUMERIC_ID = /^\d{4,}$/
const LONG_TOKEN = /^[A-Za-z0-9._~+/-]{32,}$/
const MAX_ROUTE_DISPLAY_CHARS = 80
const MAX_REQUEST_ID_DISPLAY_CHARS = 32
const MIN_REQUEST_ID_DISPLAY_CHARS = 4
const MIN_HTTP_STATUS = 100
const MAX_HTTP_STATUS = 599
const SECONDS_PER_MINUTE = 60
const SECONDS_PER_HOUR = 3_600
const SECONDS_PER_DAY = 86_400
const PERCENT_PER_RATIO = 100
const WHOLE_PERCENT_THRESHOLD = 10

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function count(value: unknown): number | null {
  if (typeof value === 'string' && !value.trim()) return null
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(number) && number >= 0
    ? Math.min(Math.floor(number), Number.MAX_SAFE_INTEGER)
    : null
}

function decodeSegment(segment: string): string {
  try { return decodeURIComponent(segment) } catch { return segment }
}

function isSensitiveSegment(segment: string): boolean {
  return /[@/\\?#]/.test(segment) || UUID.test(segment) || HEX_ID.test(segment) || NUMERIC_ID.test(segment) ||
    (LONG_TOKEN.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment))
}

function redactSegment(segment: string): string {
  if (!segment || segment.startsWith(':')) return segment
  return isSensitiveSegment(decodeSegment(segment)) ? ':id' : segment
}

export function sanitizeHealthRoute(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/')) return '—'
  const path = value.split(/[?#]/, 1)[0].split('/').map(redactSegment).join('/').replace(/\/{2,}/g, '/')
  const capped = path.slice(0, MAX_ROUTE_DISPLAY_CHARS)
  return capped || '—'
}

export function sanitizeHealthRequestId(value: unknown): string {
  if (typeof value !== 'string') return '—'
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, MAX_REQUEST_ID_DISPLAY_CHARS)
  return cleaned.length >= MIN_REQUEST_ID_DISPLAY_CHARS ? cleaned : '—'
}

function normalizeRecentError(value: unknown): SystemHealthRecentError | null {
  const row = record(value)
  if (!row) return null
  const status = count(row.status)
  if (status === null || status < MIN_HTTP_STATUS || status > MAX_HTTP_STATUS) return null
  const method = typeof row.method === 'string' && METHODS.has(row.method.toUpperCase())
    ? row.method.toUpperCase()
    : '—'
  const at = typeof row.at === 'string' && !Number.isNaN(Date.parse(row.at)) ? row.at : ''
  return {
    at,
    method,
    route: sanitizeHealthRoute(row.route),
    status,
    requestId: sanitizeHealthRequestId(row.requestId),
  }
}

function normalizeTraffic(data: Record<string, unknown>) {
  const uptimeSeconds = count(data.uptimeSeconds)
  const requests = count(data.requests)
  const errors = count(data.errors)
  return uptimeSeconds === null || requests === null || errors === null ? null : { uptimeSeconds, requests, errors }
}

function normalizeStorage(value: unknown): SystemHealth['storage'] | null {
  const storage = record(value)
  if (!storage) return null
  const connected = count(storage.connected)
  const unhealthy = count(storage.unhealthy)
  const stale = count(storage.stale)
  return connected === null || unhealthy === null || stale === null ? null : { connected, unhealthy, stale }
}

export function normalizeSystemHealth(value: unknown): SystemHealth | null {
  const data = record(value)
  if (!data) return null
  if (data.status !== 'ok' && data.status !== 'degraded') return null
  if (data.database !== 'ok' && data.database !== 'error') return null
  const traffic = normalizeTraffic(data)
  const storage = normalizeStorage(data.storage)
  if (!traffic || !storage || !Array.isArray(data.recentErrors)) return null
  const recentErrors = data.recentErrors
    .map(normalizeRecentError)
    .filter((row): row is SystemHealthRecentError => row !== null)
    .slice(0, SYSTEM_HEALTH_MAX_RECENT_ERRORS)
  return {
    status: data.status,
    ...traffic,
    ...(data.storageUnavailable === true && { storageUnavailable: true as const }),
    storage,
    database: data.database,
    recentErrors,
  }
}

const uptimeUnits: [number, string][] = [[SECONDS_PER_DAY, 'd'], [SECONDS_PER_HOUR, 'h'], [SECONDS_PER_MINUTE, 'm'], [1, 's']]
const healthCountFormatter = new Intl.NumberFormat('en-US')

export function formatUptime(seconds: unknown): string {
  const total = count(seconds)
  if (total === null || typeof seconds === 'string') return 'Unknown'
  const parts: string[] = []
  let remaining = total
  for (const [size, label] of uptimeUnits) {
    const amount = Math.floor(remaining / size)
    if (amount) parts.push(`${amount}${label}`)
    remaining -= amount * size
    if (parts.length === 2) break
  }
  return parts.join(' ') || '0s'
}

export function formatHealthCount(value: unknown): string {
  if (typeof value !== 'number') return 'Unknown'
  const number = count(value)
  return number === null ? 'Unknown' : healthCountFormatter.format(number)
}

export function errorRateLabel(requests: unknown, errors: unknown): string | null {
  const total = count(requests)
  const failed = count(errors)
  if (total === null || failed === null || total === 0) return null
  const percent = Math.min(1, failed / total) * PERCENT_PER_RATIO
  const formatted = percent >= WHOLE_PERCENT_THRESHOLD ? percent.toFixed(0) : percent.toFixed(1).replace(/\.0$/, '')
  return `${formatted}%`
}

// WHY: System health reads are manual-only; subscribing must not start a request.
export function createSystemHealthLoader(load: (signal: AbortSignal) => Promise<unknown>) {
  let snapshot: SystemHealthSnapshot = { phase: 'idle', data: null, error: null, checkedAt: null }
  const listeners = new Set<() => void>()
  let controller: AbortController | null = null
  let sequence = 0

  function emit(next: SystemHealthSnapshot) {
    snapshot = next
    listeners.forEach((listener) => listener())
  }

  async function refresh() {
    controller?.abort()
    const current = new AbortController()
    controller = current
    const attempt = ++sequence
    const previous = snapshot
    emit({ ...previous, phase: 'loading', error: null })
    try {
      const raw = await load(current.signal)
      if (current.signal.aborted || attempt !== sequence) return
      const data = normalizeSystemHealth(raw)
      emit(data ? { phase: 'success', data, error: null, checkedAt: new Date().toISOString() }
        : { ...previous, phase: 'error', error: SYSTEM_HEALTH_INVALID_ERROR })
    } catch {
      if (current.signal.aborted || attempt !== sequence) return
      emit({ ...previous, phase: 'error', error: SYSTEM_HEALTH_ERROR })
    } finally {
      if (controller === current) controller = null
    }
  }

  function cancel() {
    controller?.abort()
    controller = null
    sequence++
    if (snapshot.phase === 'loading') emit({ ...snapshot, phase: snapshot.data ? 'success' : 'idle', error: null })
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
    cancel,
  }
}
