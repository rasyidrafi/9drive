const HTTP_OK = 200
const HTTP_NO_CONTENT = 204
const HTTP_RESET_CONTENT = 205
const HTTP_NOT_MODIFIED = 304
const HTTP_MAX_STATUS = 599

export const UPLOAD_INACTIVITY_TIMEOUT_MS = 60_000

type UploadOptions = Pick<RequestInit, 'method' | 'credentials' | 'body' | 'signal'> & {
  onUploadProgress?: (loaded: number) => void
}

type UploadRequest = {
  url: string
  options: UploadOptions
  headers: Headers
}

type UploadCompletion = {
  resolve: (response: Response) => void
  reject: (error: Error) => void
}

function abortError(signal?: AbortSignal | null) {
  const reason: unknown = signal?.reason
  if (reason instanceof Error) return reason
  if (typeof reason === 'string') return new DOMException(reason, 'AbortError')
  return new DOMException('The operation was aborted.', 'AbortError')
}

function uploadTimeoutError() {
  return new DOMException('Upload timed out due to inactivity', 'TimeoutError')
}

function readMethod(method: UploadOptions['method']) {
  return typeof method === 'string' && method !== '' ? method : 'GET'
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
  if (
    typeof response === 'string' ||
    response instanceof Blob ||
    response instanceof ArrayBuffer ||
    ArrayBuffer.isView(response)
  ) {
    return response as BodyInit
  }
  return null
}

function buildUploadResponse(xhr: XMLHttpRequest) {
  const status = xhr.status
  const body =
    status === HTTP_NO_CONTENT || status === HTTP_RESET_CONTENT || status === HTTP_NOT_MODIFIED
      ? null
      : responseBody(xhr)
  return new Response(body, {
    status,
    statusText: xhr.statusText || '',
    headers: responseHeaders(xhr),
  })
}

class UploadXhr {
  private readonly request: UploadRequest
  private readonly completion: UploadCompletion
  private readonly xhr = new XMLHttpRequest()
  private readonly onAbort = () => {
    if (!this.settle()) return
    this.xhr.abort()
    this.completion.reject(abortError(this.request.options.signal))
  }
  private settled = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(request: UploadRequest, completion: UploadCompletion) {
    this.request = request
    this.completion = completion
  }

  start() {
    const { options, url, headers } = this.request
    this.xhr.open(readMethod(options.method), url, true)
    if (options.credentials === 'include') this.xhr.withCredentials = true
    this.xhr.responseType = 'blob'
    headers.forEach((value, name) => this.xhr.setRequestHeader(name, value))
    this.xhr.upload.onprogress = (event) => this.onUploadProgress(event)
    this.xhr.onprogress = () => this.resetInactivityTimer()
    this.xhr.onreadystatechange = () => {
      if (this.xhr.readyState === 2) this.resetInactivityTimer()
    }
    this.xhr.onload = () => this.onLoad()
    this.xhr.onerror = () => this.fail(new TypeError('Network request failed'))
    this.xhr.ontimeout = () => this.fail(uploadTimeoutError())
    this.xhr.onabort = () => this.fail(abortError(options.signal))
    options.signal?.addEventListener('abort', this.onAbort, { once: true })
    this.resetInactivityTimer()
    this.sendBody()
  }

  private sendBody() {
    try {
      this.xhr.send((this.request.options.body ?? null) as XMLHttpRequestBodyInit | Document | null)
    } catch (error) {
      this.fail(
        error instanceof Error ? error : new Error('Upload request failed', { cause: error }),
      )
    }
  }

  private fail(error: Error) {
    if (!this.settle()) return
    this.completion.reject(error)
  }

  private settle() {
    if (this.settled) return false
    this.settled = true
    this.cleanup()
    return true
  }

  private cleanup() {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.request.options.signal?.removeEventListener('abort', this.onAbort)
  }

  private resetInactivityTimer() {
    if (this.settled) return
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => this.onInactivityTimeout(), UPLOAD_INACTIVITY_TIMEOUT_MS)
  }

  private onInactivityTimeout() {
    this.timer = undefined
    if (!this.settle()) return
    this.xhr.abort()
    this.completion.reject(uploadTimeoutError())
  }

  private onUploadProgress(event: ProgressEvent) {
    if (this.settled) return
    this.resetInactivityTimer()
    if (typeof event.loaded !== 'number' || !Number.isFinite(event.loaded)) return
    try {
      this.request.options.onUploadProgress?.(event.loaded)
    } catch {
      // WHY: Progress observers cannot break the transport.
    }
  }

  private onLoad() {
    if (!this.settle()) return
    const status = this.xhr.status
    if (status === 0 || status < HTTP_OK || status > HTTP_MAX_STATUS) {
      this.completion.reject(new TypeError('Network request failed'))
      return
    }
    try {
      this.completion.resolve(buildUploadResponse(this.xhr))
    } catch (error) {
      this.completion.reject(
        error instanceof Error ? error : new Error('Invalid upload response', { cause: error }),
      )
    }
  }
}

export function sendUploadXhr(request: UploadRequest): Promise<Response> {
  const { signal } = request.options
  if (signal?.aborted) return Promise.reject(abortError(signal))
  return new Promise((resolve, reject) => {
    const transport = new UploadXhr(request, { resolve, reject })
    transport.start()
  })
}
