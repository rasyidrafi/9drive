import { checkApiReachability, fetchWithConnectionStatus } from './api-connectivity'
import { clearAuthSession, getAccessToken, getSessionId, setAccessToken } from './auth'
import { acceptThumbnailListing, beginThumbnailListing } from './thumbnail-listing-grants'

const LOCAL_API_URL = 'http://localhost:4000'
const HTTP_BAD_REQUEST = 400
const HTTP_UNAUTHORIZED = 401
const HTTP_ACCEPTED = 202
const HTTP_NO_CONTENT = 204
const BYTES_PER_KIBIBYTE = 1024

const isProd = import.meta.env.PROD === true
const configuredApiUrl: unknown = import.meta.env.VITE_API_URL
const rawApiUrl =
  typeof configuredApiUrl === 'string' &&
  configuredApiUrl !== '' &&
  configuredApiUrl !== LOCAL_API_URL
    ? configuredApiUrl
    : undefined
export const API_URL = rawApiUrl ?? (isProd ? '/api' : LOCAL_API_URL)

export function checkApiConnection() {
  return checkApiReachability(`${API_URL}/health`)
}

export const browserSessionRequest = {
  credentials: 'include',
  referrerPolicy: 'strict-origin',
  headers: { 'X-9drive-Browser': '1', 'Content-Type': 'application/json' },
  method: 'POST',
  cache: 'no-store',
} as const

type ApiOptions = RequestInit & {
  skipAuth?: boolean
  retry?: boolean
  connectionNotice?: boolean
}

// WHY: The server can return the same JWT when it signs twice within one second.
let refreshVersion = 0

function readCredentials() {
  return { accessToken: getAccessToken(), sessionId: getSessionId(), refreshVersion }
}

type Credentials = ReturnType<typeof readCredentials>

function sameCredentials(first: Credentials, second: Credentials) {
  return (
    first.accessToken === second.accessToken &&
    first.sessionId === second.sessionId &&
    first.refreshVersion === second.refreshVersion
  )
}

function clearIfCurrent(credentials: Credentials) {
  if (sameCredentials(credentials, readCredentials())) clearAuthSession()
}

let pendingRefresh: { credentials: Credentials; promise: Promise<void> } | undefined

function refreshAccessToken(credentials: Credentials) {
  if (pendingRefresh && sameCredentials(pendingRefresh.credentials, credentials))
    return pendingRefresh.promise

  const promise = (async () => {
    const response = await fetchWithConnectionStatus(`${API_URL}/auth/refresh`, {
      ...browserSessionRequest,
      body: JSON.stringify({ sessionId: credentials.sessionId }),
    })
    if (!response.ok) {
      // WHY: Only a 401 establishes that the stored session is invalid.
      if (response.status === HTTP_UNAUTHORIZED) {
        clearIfCurrent(credentials)
        return
      }
      throw await responseError(response)
    }
    const data = (await response.json().catch(() => null)) as { accessToken?: unknown } | null
    if (typeof data?.accessToken !== 'string' || !data.accessToken.trim()) {
      throw new TypeError('Invalid session refresh response')
    }
    if (sameCredentials(credentials, readCredentials())) {
      setAccessToken(data.accessToken, credentials.sessionId)
      refreshVersion++
    }
  })().finally(() => {
    if (pendingRefresh?.promise === promise) pendingRefresh = undefined
  })

  pendingRefresh = { credentials, promise }
  return promise
}

function responseFields(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function readFailedId(row: unknown) {
  const { fileId } = responseFields(row)
  return typeof fileId === 'string' ? fileId : undefined
}

async function responseError(response: Response) {
  const {
    message: rawMessage,
    code: rawCode,
    failed,
  } = responseFields(await response.json().catch(() => null))
  const message = typeof rawMessage === 'string' ? rawMessage : undefined
  const code = typeof rawCode === 'string' ? rawCode : undefined
  // WHY: Keep only rejected file IDs, not provider diagnostics or arbitrary response bodies.
  if (
    response.status === HTTP_BAD_REQUEST &&
    Array.isArray(failed) &&
    (code === 'FILES_RESTORE_FAILED' || code === 'FILES_DELETE_FAILED')
  ) {
    const failedIds = failed.map(readFailedId)
    return Object.assign(new Error(message ?? 'Batch failed'), { failedIds })
  }
  return Object.assign(new Error(message ?? (response.statusText || 'Request failed')), {
    status: response.status,
    code,
    retryAfter: response.headers.get('Retry-After'),
  })
}

type RequestContext = {
  path: string
  options: ApiOptions
}

type RequestAttempt = {
  credentials: Credentials | null
  response: Response
}

export async function restoreBrowserSession(sessionId: string) {
  const credentials = readCredentials()
  if (credentials.sessionId === sessionId && !hasAccessToken(credentials)) {
    await refreshAccessToken(credentials)
  }
}

function hasAccessToken(credentials: Credentials) {
  return credentials.accessToken !== null && credentials.accessToken !== ''
}

function applyAuthHeader(headers: Headers, credentials: Credentials | null) {
  const token = credentials?.accessToken
  if (typeof token === 'string' && token !== '') headers.set('Authorization', `Bearer ${token}`)
}

function applyBodyHeaders(headers: Headers, options: ApiOptions) {
  const { body } = options
  if (
    body === null ||
    body === undefined ||
    body === '' ||
    body instanceof FormData ||
    headers.has('Content-Type')
  )
    return
  headers.set('Content-Type', 'application/json')
}

function buildHeaders(options: ApiOptions, credentials: Credentials | null) {
  const headers = new Headers(options.headers)
  applyAuthHeader(headers, credentials)
  applyBodyHeaders(headers, options)
  return headers
}

function sendRequest({ path, options }: RequestContext, credentials: Credentials | null) {
  const headers = buildHeaders(options, credentials)
  const url = `${API_URL}${path}`
  const { skipAuth, retry, connectionNotice = true, ...init } = options
  const send = connectionNotice ? fetchWithConnectionStatus : fetch
  return send(url, { ...init, headers })
}

function needsRefresh(context: RequestContext, attempt: RequestAttempt) {
  return (
    attempt.response.status === HTTP_UNAUTHORIZED &&
    context.options.retry !== false &&
    attempt.credentials !== null &&
    hasAccessToken(attempt.credentials) &&
    attempt.credentials.sessionId !== null
  )
}

function canReplay(credentials: Credentials, current: Credentials) {
  return (
    current.sessionId === credentials.sessionId &&
    hasAccessToken(current) &&
    !sameCredentials(credentials, current)
  )
}

async function retryUnauthorized(context: RequestContext, attempt: RequestAttempt) {
  if (attempt.credentials === null) return attempt
  // WHY: A late 401 may already have fresh credentials. Recheck the session immediately before replay.
  if (sameCredentials(attempt.credentials, readCredentials())) {
    await refreshAccessToken(attempt.credentials)
  }
  const current = readCredentials()
  if (!canReplay(attempt.credentials, current)) return attempt
  return { credentials: current, response: await sendRequest(context, current) }
}

async function failedResponse(response: Response, credentials: Credentials | null) {
  if (response.status === HTTP_UNAUTHORIZED && credentials !== null && hasAccessToken(credentials)) {
    clearIfCurrent(credentials)
  }
  return await responseError(response)
}

async function request(path: string, options: ApiOptions): Promise<Response> {
  const context: RequestContext = { path, options }
  const credentials = options.skipAuth ? null : readCredentials()
  let attempt: RequestAttempt = { credentials, response: await sendRequest(context, credentials) }
  if (needsRefresh(context, attempt)) attempt = await retryUnauthorized(context, attempt)
  if (!attempt.response.ok) throw await failedResponse(attempt.response, attempt.credentials)
  return attempt.response
}

export async function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const ticket = beginThumbnailListing(path, options.method)
  const response = await request(path, options)
  // WHY: Mutation endpoints can answer with 204 and no JSON body.
  if (response.status === HTTP_NO_CONTENT) return undefined as T
  const data = await (response.json() as Promise<T>)
  if (!options.signal?.aborted) acceptThumbnailListing(ticket, data)
  return data
}

// WHY: A missing derivative is a queued job, not an image or a permanent error.
export async function requestThumbnail(
  path: string,
  signal: AbortSignal,
): Promise<{ blob: Blob | null; retryAfter: string | null }> {
  const response = await request(path, { signal, connectionNotice: false })
  if (response.status === HTTP_ACCEPTED)
    return { blob: null, retryAfter: response.headers.get('Retry-After') }
  const blob = await response.blob()
  if (!blob.type.startsWith('image/')) throw new Error('Invalid thumbnail')
  return { blob, retryAfter: null }
}

export async function apiBlob(path: string, options: ApiOptions = {}): Promise<Blob> {
  return await (await request(path, options)).blob()
}

export async function apiBoundedBinary(path: string, { limit, ...options }: ApiOptions & { limit: number }): Promise<Uint8Array> {
  const response = await request(path, { connectionNotice: false, ...options })
  if (response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/octet-stream') {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Invalid binary response')
  }
  return await readBoundedBinary(response, limit)
}

async function readBoundedBinary(response: Response, limit: number) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing binary response')
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > limit) throw new Error('Binary response exceeds limit')
      chunks.push(chunk.value)
    }
    const result = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.byteLength }
    return result
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export function formatBytes(input: string | number | bigint | null | undefined) {
  if (input === null || input === undefined) return '--'
  const bytes = Number(input)
  if (!Number.isFinite(bytes)) return '--'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(
    Math.floor(Math.log(bytes) / Math.log(BYTES_PER_KIBIBYTE)),
    units.length - 1,
  )
  const unit = index >= 0 ? units.at(index) : undefined
  return `${(bytes / BYTES_PER_KIBIBYTE ** index).toFixed(index === 0 ? 0 : 2)} ${unit}`
}

const dateFormatter = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' })

export function formatDate(value: string) {
  return dateFormatter.format(new Date(value))
}
