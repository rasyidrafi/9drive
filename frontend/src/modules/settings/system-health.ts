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
  /** Fixed, local copy only — never a backend/server error message. */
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

function redactSegment(segment: string): string {
  if (!segment || segment.startsWith(':')) return segment
  let decoded = segment
  try { decoded = decodeURIComponent(segment) } catch { /* keep the raw segment for the checks below */ }
  if (
    decoded.includes('@') ||
    /[/\\?#]/.test(decoded) ||
    UUID.test(decoded) ||
    HEX_ID.test(decoded) ||
    NUMERIC_ID.test(decoded) ||
    (LONG_TOKEN.test(decoded) && /\d/.test(decoded) && /[A-Za-z]/.test(decoded))
  ) return ':id'
  return segment
}

/** Display-only route: no query/fragment, concrete IDs replaced by `:id`. */
export function sanitizeHealthRoute(value: unknown): string {
  if (typeof value !== 'string' || !value.startsWith('/')) return '—'
  const path = value.split(/[?#]/, 1)[0].split('/').map(redactSegment).join('/').replace(/\/{2,}/g, '/')
  const capped = path.length > 80 ? path.slice(0, 80) : path
  return capped || '—'
}

export function sanitizeHealthRequestId(value: unknown): string {
  if (typeof value !== 'string') return '—'
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32)
  return cleaned.length >= 4 ? cleaned : '—'
}

function normalizeRecentError(value: unknown): SystemHealthRecentError | null {
  const row = record(value)
  if (!row) return null
  const status = count(row.status)
  if (status === null || status < 100 || status > 599) return null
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

/**
 * Narrow an untrusted health payload to the exact fields the panel may show.
 * Extra fields (messages, stacks, credentials, …) are dropped, never rendered.
 */
export function normalizeSystemHealth(value: unknown): SystemHealth | null {
  const data = record(value)
  if (!data) return null
  if (data.status !== 'ok' && data.status !== 'degraded') return null
  if (data.database !== 'ok' && data.database !== 'error') return null
  const uptimeSeconds = count(data.uptimeSeconds)
  const requests = count(data.requests)
  const errors = count(data.errors)
  const storage = record(data.storage)
  if (uptimeSeconds === null || requests === null || errors === null || !storage) return null
  const connected = count(storage.connected)
  const unhealthy = count(storage.unhealthy)
  const stale = count(storage.stale)
  if (connected === null || unhealthy === null || stale === null) return null
  if (!Array.isArray(data.recentErrors)) return null
  const recentErrors = data.recentErrors
    .map(normalizeRecentError)
    .filter((row): row is SystemHealthRecentError => row !== null)
    .slice(0, SYSTEM_HEALTH_MAX_RECENT_ERRORS)
  return {
    status: data.status,
    uptimeSeconds,
    requests,
    errors,
    ...(data.storageUnavailable === true && { storageUnavailable: true as const }),
    storage: { connected, unhealthy, stale },
    database: data.database,
    recentErrors,
  }
}

export function formatUptime(seconds: unknown): string {
  const total = count(seconds)
  if (total === null || typeof seconds === 'string') return 'Unknown'
  const units: Array<[number, string]> = [[86400, 'd'], [3600, 'h'], [60, 'm'], [1, 's']]
  const parts: string[] = []
  let remaining = total
  for (const [size, label] of units) {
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
  return number === null ? 'Unknown' : new Intl.NumberFormat('en-US').format(number)
}

export function errorRateLabel(requests: unknown, errors: unknown): string | null {
  const total = count(requests)
  const failed = count(errors)
  if (total === null || failed === null || total === 0) return null
  const percent = Math.min(100, (failed / total) * 100)
  const formatted = percent >= 10 ? percent.toFixed(0) : percent.toFixed(1).replace(/\.0$/, '')
  return `${formatted}%`
}

/**
 * Manual-only loader. Creating it (or subscribing) never reads; only
 * `refresh()` calls `load`. A refresh aborts the previous read, late results
 * are ignored, and a failed reload keeps the last good snapshot on screen.
 */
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
    emit({ phase: 'loading', data: previous.data, error: null, checkedAt: previous.checkedAt })
    try {
      const raw = await load(current.signal)
      if (current.signal.aborted || attempt !== sequence) return
      const data = normalizeSystemHealth(raw)
      if (!data) {
        emit({ phase: 'error', data: previous.data, error: SYSTEM_HEALTH_INVALID_ERROR, checkedAt: previous.checkedAt })
        return
      }
      emit({ phase: 'success', data, error: null, checkedAt: new Date().toISOString() })
    } catch {
      if (current.signal.aborted || attempt !== sequence) return
      emit({ phase: 'error', data: previous.data, error: SYSTEM_HEALTH_ERROR, checkedAt: previous.checkedAt })
    } finally {
      if (controller === current) controller = null
    }
  }

  function cancel() {
    controller?.abort()
    controller = null
    sequence++
    if (snapshot.phase === 'loading') {
      emit({
        phase: snapshot.data ? 'success' : 'idle',
        data: snapshot.data,
        error: null,
        checkedAt: snapshot.checkedAt,
      })
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh,
    cancel,
  }
}
