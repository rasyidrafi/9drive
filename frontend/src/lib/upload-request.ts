import { apiFetch } from '@/lib/api'

const UPLOAD_API_TIMEOUT_MS = 60_000

export async function withUploadDeadline<T>({ signal, timeoutMs }: { signal?: AbortSignal; timeoutMs: number }, request: (signal: AbortSignal) => Promise<T>) {
  signal?.throwIfAborted()
  const controller = new AbortController()
  const linked = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new DOMException('Upload request timed out', 'TimeoutError')
        controller.abort(error)
        reject(error)
      }, timeoutMs)
    })
    // WHY: apiFetch can wait on a shared auth refresh that doesn't use the request's signal.
    return await Promise.race([request(linked), timeout])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function uploadApiFetch<T>(path: string, options: RequestInit = {}) {
  return withUploadDeadline({ signal: options.signal ?? undefined, timeoutMs: UPLOAD_API_TIMEOUT_MS },
    signal => apiFetch<T>(path, { ...options, signal }))
}
