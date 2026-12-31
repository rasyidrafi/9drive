const HTTP_BAD_GATEWAY = 502
const HTTP_UNAVAILABLE = 503
const HTTP_GATEWAY_TIMEOUT = 504
const GATEWAY_FAILURES = new Set([HTTP_BAD_GATEWAY, HTTP_UNAVAILABLE, HTTP_GATEWAY_TIMEOUT])
const CHECK_TIMEOUT_MS = 5000
const listeners = new Set<() => void>()
let failure: symbol | null = null

export function subscribeApiConnection(onChange: () => void) {
  listeners.add(onChange)
  return () => { listeners.delete(onChange) }
}

export function apiConnectionFailed() {
  return failure !== null
}

function markUnavailable() {
  const wasUnavailable = apiConnectionFailed()
  failure = Symbol()
  if (!wasUnavailable) listeners.forEach(onChange => onChange())
}

function markReachable(previous: symbol | null) {
  if (previous === null || previous !== failure) return
  failure = null
  listeners.forEach(onChange => onChange())
}

function isGatewayFailure(response: Response) {
  // WHY: A structured API error can describe a single unavailable file or optional service.
  return GATEWAY_FAILURES.has(response.status) && !response.headers.get('Content-Type')?.includes('json')
}

export async function fetchWithConnectionStatus(url: string, init: RequestInit) {
  const previous = failure
  let response: Response
  try {
    response = await fetch(url, init)
  } catch (reason) {
    if (init.signal?.aborted !== true && !(reason instanceof Error && reason.name === 'AbortError')) markUnavailable()
    throw reason
  }
  if (init.signal?.aborted !== true) {
    if (isGatewayFailure(response)) markUnavailable()
    else if (response.ok) markReachable(previous)
  }
  return response
}

export async function checkApiReachability(url: string) {
  const previous = failure
  try {
    const response = await fetch(url, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) })
    const data = response.ok ? await response.json() as { status?: unknown } | null : null
    if (data?.status === 'ok') {
      markReachable(previous)
      return
    }
  } catch { /* WHY: Keep the notice visible until a check succeeds. */ }
  if (failure === previous) markUnavailable()
}
