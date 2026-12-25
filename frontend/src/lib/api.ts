import { clearAuthSession, getAccessToken, getRefreshToken, setAccessToken } from '@/lib/auth'

const isProd = import.meta.env.PROD
const rawApiUrl = import.meta.env.VITE_API_URL
export const API_URL = (rawApiUrl && rawApiUrl !== 'http://localhost:4000')
  ? rawApiUrl
  : (isProd ? '/api' : 'http://localhost:4000')


type ApiOptions = RequestInit & { skipAuth?: boolean; retry?: boolean }

// The server can return the same JWT when it signs twice within one second.
let refreshVersion = 0

function readCredentials() {
  return { accessToken: getAccessToken(), refreshToken: getRefreshToken(), refreshVersion }
}

type Credentials = ReturnType<typeof readCredentials>

function sameCredentials(a: Credentials, b: Credentials) {
  return a.accessToken === b.accessToken && a.refreshToken === b.refreshToken && a.refreshVersion === b.refreshVersion
}

function clearIfCurrent(credentials: Credentials) {
  if (sameCredentials(credentials, readCredentials())) clearAuthSession()
}

let pendingRefresh: { credentials: Credentials; promise: Promise<void> } | undefined

function refreshAccessToken(credentials: Credentials) {
  if (pendingRefresh && sameCredentials(pendingRefresh.credentials, credentials)) return pendingRefresh.promise

  const promise = (async () => {
    const response = await fetch(`${API_URL}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: credentials.refreshToken }),
    })
    if (!response.ok) {
      clearIfCurrent(credentials)
      return
    }
    const data = await response.json() as { accessToken: string }
    if (sameCredentials(credentials, readCredentials())) {
      setAccessToken(data.accessToken)
      refreshVersion++
    }
  })().finally(() => {
    if (pendingRefresh?.promise === promise) pendingRefresh = undefined
  })

  pendingRefresh = { credentials, promise }
  return promise
}

async function request(path: string, options: ApiOptions): Promise<Response> {
  function send(credentials: Credentials | null) {
    const headers = new Headers(options.headers)
    if (credentials?.accessToken) headers.set('Authorization', `Bearer ${credentials.accessToken}`)
    if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    return fetch(`${API_URL}${path}`, { ...options, headers })
  }

  let credentials = options.skipAuth ? null : readCredentials()
  let response = await send(credentials)
  if (response.status === 401 && options.retry !== false && credentials?.refreshToken) {
    let current = readCredentials()
    if (current.refreshToken === credentials.refreshToken) {
      // A late 401 can use the credentials already refreshed by another request.
      if (sameCredentials(credentials, current)) {
        await refreshAccessToken(credentials)
        current = readCredentials()
      }
      if (current.refreshToken === credentials.refreshToken && current.accessToken && !sameCredentials(credentials, current)) {
        credentials = current
        response = await send(credentials)
      }
    }
  }

  if (!response.ok) {
    if (response.status === 401 && credentials) clearIfCurrent(credentials)
    const error = await response.json().catch(() => ({ message: response.statusText }))
    // These batch failures carry confirmed per-file outcomes. Keep only
    // rejected IDs, never provider diagnostics or arbitrary response bodies.
    if (response.status === 400 && Array.isArray(error?.failed) &&
        (error.code === 'FILES_RESTORE_FAILED' || error.code === 'FILES_DELETE_FAILED')) {
      const failedIds = error.failed.map((row: { fileId?: string } | null) => row?.fileId)
      throw Object.assign(new Error(error.message ?? 'Batch failed'), { failedIds })
    }
    throw Object.assign(new Error(error?.message ?? 'Request failed'), { status: response.status, retryAfter: response.headers.get('Retry-After') })
  }

  return response
}

export async function apiFetch<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const response = await request(path, options)
  // Mutation endpoints such as built-in worker updates answer with 204 and no JSON body.
  if (response.status === 204) return undefined as T
  return response.json() as Promise<T>
}

/** A missing derivative is a queued job, not an image or a permanent error. */
export async function requestThumbnail(path: string, signal: AbortSignal): Promise<{ blob: Blob | null; retryAfter: string | null }> {
  const response = await request(path, { signal })
  if (response.status === 202) return { blob: null, retryAfter: response.headers.get('Retry-After') }
  const blob = await response.blob()
  if (!blob.type.startsWith('image/')) throw new Error('Invalid thumbnail')
  return { blob, retryAfter: null }
}

export async function apiBlob(path: string, options: ApiOptions = {}): Promise<Blob> {
  return (await request(path, options)).blob()
}

export function formatBytes(input: string | number | bigint | null | undefined) {
  if (input === null || input === undefined) return '--'
  const bytes = Number(input)
  if (!Number.isFinite(bytes)) return '--'
  if (bytes === 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1)
  return `${(bytes / 1024 ** index).toFixed(index === 0 ? 0 : 2)} ${units[index]}`
}

export function formatDate(value: string) {
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}
