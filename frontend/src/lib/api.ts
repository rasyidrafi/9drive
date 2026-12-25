import { clearAuthSession, getAccessToken, getRefreshToken, setAccessToken } from './auth'

const isProd = import.meta.env.PROD
const rawApiUrl = import.meta.env.VITE_API_URL
export const API_URL = (rawApiUrl && rawApiUrl !== 'http://localhost:4000')
  ? rawApiUrl
  : (isProd ? '/api' : 'http://localhost:4000')


type ApiOptions = RequestInit & {
  skipAuth?: boolean
  retry?: boolean
  onUploadProgress?: (loaded: number) => void
}

export const UPLOAD_INACTIVITY_TIMEOUT_MS = 60_000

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
      // The refresh endpoint uses 401 for an expired, revoked, or unknown session.
      // Other failures do not establish that the stored credentials are invalid.
      if (response.status === 401) {
        clearIfCurrent(credentials)
        return
      }
      throw await responseError(response)
    }
    const data = await response.json().catch(() => null) as { accessToken?: unknown } | null
    if (typeof data?.accessToken !== 'string' || !data.accessToken.trim()) {
      throw new TypeError('Invalid session refresh response')
    }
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

function abortError(signal?: AbortSignal | null) {
  if (signal?.reason !== undefined) return signal.reason
  return new DOMException('The operation was aborted.', 'AbortError')
}

function uploadTimeoutError() {
  return new DOMException('Upload timed out due to inactivity', 'TimeoutError')
}

function responseHeaders(xhr: XMLHttpRequest) {
  const headers = new Headers()
  for (const line of xhr.getAllResponseHeaders().split(/\r?\n/)) {
    const separator = line.indexOf(':')
    if (separator <= 0) continue
    const name = line.slice(0, separator).trim()
    if (name) headers.append(name, line.slice(separator + 1).trim())
  }
  return headers
}

function responseBody(xhr: XMLHttpRequest): BodyInit | null {
  const response: unknown = xhr.response
  if (typeof response === 'string' || response instanceof Blob ||
      response instanceof ArrayBuffer || ArrayBuffer.isView(response)) {
    return response as BodyInit
  }
  return null
}

function sendUploadXhr(url: string, options: ApiOptions, headers: Headers): Promise<Response> {
  return new Promise((resolve, reject) => {
    const signal = options.signal
    if (signal?.aborted) {
      reject(abortError(signal))
      return
    }

    const xhr = new XMLHttpRequest()
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    function cleanup() {
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      signal?.removeEventListener('abort', onAbort)
    }

    function fail(error: unknown) {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    function resetInactivityTimer() {
      if (settled) return
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        if (settled) return
        settled = true
        cleanup()
        xhr.abort()
        reject(uploadTimeoutError())
      }, UPLOAD_INACTIVITY_TIMEOUT_MS)
    }

    function onAbort() {
      if (settled) return
      settled = true
      cleanup()
      xhr.abort()
      reject(abortError(signal))
    }

    function onUploadProgress(event: ProgressEvent) {
      if (settled) return
      resetInactivityTimer()
      if (typeof event.loaded !== 'number' || !Number.isFinite(event.loaded)) return
      try {
        options.onUploadProgress?.(event.loaded)
      } catch {
        // Progress observers cannot break the transport.
      }
    }

    function onLoad() {
      if (settled) return
      settled = true
      cleanup()
      const status = xhr.status
      if (!status || status < 200 || status > 599) {
        reject(new TypeError('Network request failed'))
        return
      }
      try {
        const body = status === 204 || status === 205 || status === 304 ? null : responseBody(xhr)
        resolve(new Response(body, {
          status,
          statusText: xhr.statusText || '',
          headers: responseHeaders(xhr),
        }))
      } catch (error) {
        reject(error)
      }
    }

    const onProgress = () => resetInactivityTimer()
    const onReadyStateChange = () => { if (xhr.readyState === 2) resetInactivityTimer() }
    const onError = () => fail(new TypeError('Network request failed'))
    const onTimeout = () => fail(uploadTimeoutError())
    const onXhrAbort = () => fail(abortError(signal))

    xhr.open(options.method || 'GET', url, true)
    if (options.credentials === 'include') xhr.withCredentials = true
    xhr.responseType = 'blob'
    headers.forEach((value, name) => xhr.setRequestHeader(name, value))
    xhr.upload.onprogress = onUploadProgress
    xhr.onprogress = onProgress
    xhr.onreadystatechange = onReadyStateChange
    xhr.onload = onLoad
    xhr.onerror = onError
    xhr.ontimeout = onTimeout
    xhr.onabort = onXhrAbort
    signal?.addEventListener('abort', onAbort, { once: true })
    resetInactivityTimer()
    try {
      xhr.send((options.body ?? null) as XMLHttpRequestBodyInit | Document | null)
    } catch (error) {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
  })
}

async function responseError(response: Response) {
  const error = await response.json().catch(() => null)
  // These batch failures carry confirmed per-file outcomes. Keep only
  // rejected IDs, never provider diagnostics or arbitrary response bodies.
  if (response.status === 400 && Array.isArray(error?.failed) &&
      (error.code === 'FILES_RESTORE_FAILED' || error.code === 'FILES_DELETE_FAILED')) {
    const failedIds = error.failed.map((row: { fileId?: string } | null) => row?.fileId)
    return Object.assign(new Error(error.message ?? 'Batch failed'), { failedIds })
  }
  return Object.assign(new Error(error?.message ?? (response.statusText || 'Request failed')), {
    status: response.status, code: error?.code, retryAfter: response.headers.get('Retry-After'),
  })
}

async function request(path: string, options: ApiOptions): Promise<Response> {
  function send(credentials: Credentials | null) {
    const headers = new Headers(options.headers)
    if (credentials?.accessToken) headers.set('Authorization', `Bearer ${credentials.accessToken}`)
    if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json')
    const url = `${API_URL}${path}`
    if (options.onUploadProgress && typeof XMLHttpRequest !== 'undefined') {
      return sendUploadXhr(url, options, headers)
    }
    const init = { ...options, headers } as ApiOptions
    delete init.skipAuth
    delete init.retry
    delete init.onUploadProgress
    return fetch(url, init)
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
    throw await responseError(response)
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
