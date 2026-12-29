import { useEffect, useState } from 'react'

import { privateAssets, type PreviewAssets } from './video-index'

export type MediaManifest = PreviewAssets & {
  state: 'pending' | 'ready' | 'failed' | 'original'
  image?: string
  hls?: string
  remux?: string
  storyboard?: string
  poster?: string
}
export type ManifestResult = MediaManifest | { state: 'loading' | 'unavailable' }

const MAX_POLL_ATTEMPTS = 8
const DEFAULT_POLL_ATTEMPTS = 4
const REQUEST_TIMEOUT_MS = 8000
const MAX_RETRY_DELAY_MS = 4000
const INITIAL_RETRY_DELAY_MS = 1000
const INITIAL_SOURCE_WAIT_MS = 200
const HTTP_CONFLICT = 409

function directory(previewUrl: string): URL {
  const base = new URL(
    previewUrl,
    typeof document === 'undefined' ? 'http://localhost/' : document.baseURI,
  )
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/`
  base.hash = ''
  return base
}

export function resolveMediaResource(previewUrl: string, path: string): string | undefined {
  try {
    const url = new URL(path, directory(previewUrl))
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch {
    return undefined
  }
}

export function mediaManifestUrl(previewUrl: string): string {
  const base = directory(previewUrl)
  const result = new URL('media.json', base)
  result.search = base.search
  return result.href
}

function parseManifest(previewUrl: string, value: unknown): MediaManifest {
  if (value === null || typeof value !== 'object' || !('state' in value)) {
    throw new Error('Invalid media manifest')
  }
  const { state, image, hls, remux, storyboard, poster } = value as Record<string, unknown>
  if (state !== 'pending' && state !== 'ready' && state !== 'failed' && state !== 'original') {
    throw new Error('Invalid media manifest')
  }
  const resources = Object.entries({ image, hls, remux, storyboard, poster }).flatMap<
    [string, string | undefined]
  >(([key, path]) =>
    typeof path === 'string' && path !== '' ? [[key, resolveMediaResource(previewUrl, path)]] : [],
  )
  return { state, ...Object.fromEntries(resources), ...privateAssets(directory(previewUrl), value) }
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    function abortReason() {
      const reason: unknown = signal.reason
      return reason instanceof Error
        ? reason
        : new DOMException('Media request cancelled', 'AbortError')
    }
    if (signal.aborted) {
      reject(abortReason())
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    function abort() {
      clearTimeout(timer)
      reject(abortReason())
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

type PollOptions = {
  fetch?: typeof fetch
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  attempts?: number
  timeoutMs?: number
}

async function requestManifest(url: string, { fetch: send, signal }: { fetch: typeof fetch; signal: AbortSignal }) {
  const get = () => send(url, { signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
  const response = await get()
  if (response.status !== HTTP_CONFLICT) return response
  // WHY: A manual frame can be published between the source lookup and the poster check.
  const error: unknown = await response.json()
  if (error === null || typeof error !== 'object' || !('code' in error) || error.code !== 'THUMBNAIL_VERSION_STALE') return response
  signal.throwIfAborted()
  return await get()
}

async function readManifest(
  previewUrl: string,
  request: {
    fetch: typeof fetch
    signal: AbortSignal
    timeoutMs: number
  },
) {
  if (request.signal.aborted) return undefined
  const controller = new AbortController()
  const abort = () => controller.abort()
  request.signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, request.timeoutMs)
  const cancelled = new Promise<never>((_resolve, reject) => {
    controller.signal.onabort = () =>
      reject(new DOMException('Media request cancelled', 'AbortError'))
  })
  try {
    const read = async () => {
      const response = await requestManifest(mediaManifestUrl(previewUrl), { fetch: request.fetch, signal: controller.signal })
      if (!response.ok) throw new Error('Media manifest unavailable')
      return parseManifest(previewUrl, await response.json())
    }
    const result = await Promise.race([read(), cancelled])
    return controller.signal.aborted ? undefined : result
  } finally {
    clearTimeout(timer)
    request.signal.removeEventListener('abort', abort)
    controller.signal.onabort = null
  }
}

function manifestFailure(previous: Partial<MediaManifest>): ManifestResult {
  return previous.poster !== undefined ? { ...previous, state: 'failed' } : { state: 'unavailable' }
}

async function waitForRetry(
  attempt: number,
  retry: { wait: NonNullable<PollOptions['wait']>; signal: AbortSignal; attempts: number },
) {
  if (attempt + 1 >= retry.attempts) return true
  try {
    await retry.wait(
      Math.min(MAX_RETRY_DELAY_MS, INITIAL_RETRY_DELAY_MS * 2 ** attempt),
      retry.signal,
    )
    return true
  } catch {
    return false
  }
}

function pollConfig(options: PollOptions, signal: AbortSignal) {
  const attempts = Math.max(
    1,
    Math.min(MAX_POLL_ATTEMPTS, options.attempts ?? DEFAULT_POLL_ATTEMPTS),
  )
  return {
    request: {
      fetch: options.fetch ?? fetch,
      signal,
      timeoutMs: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
    },
    retry: { wait: options.wait ?? delay, signal, attempts },
  }
}

export async function pollMediaManifest({
  previewUrl,
  signal,
  onUpdate,
  ...options
}: PollOptions & {
  previewUrl: string
  signal: AbortSignal
  onUpdate: (result: ManifestResult) => void
}) {
  const { request, retry } = pollConfig(options, signal)
  let previous: Partial<MediaManifest> = {}
  for (let attempt = 0; attempt < retry.attempts; attempt++) {
    try {
      const current = await readManifest(previewUrl, request)
      if (current === undefined || signal.aborted) return
      const result = { ...previous, ...current }
      previous = result
      onUpdate(result)
      if (result.state !== 'pending') return
    } catch {
      if (!signal.aborted) onUpdate(manifestFailure(previous))
      return
    }
    if (!(await waitForRetry(attempt, retry))) return
  }
  if (!signal.aborted) onUpdate({ ...previous, state: 'failed' })
}

export function useMediaManifest(
  previewUrl?: string,
  posterVersion?: string | null,
): ManifestResult {
  const [current, setCurrent] = useState<{ url: string; posterVersion?: string | null; result: ManifestResult }>()
  useEffect(() => {
    if (previewUrl === undefined || previewUrl === '') return
    const controller = new AbortController()
    void pollMediaManifest({
      previewUrl,
      signal: controller.signal,
      onUpdate: (result) => setCurrent({ url: previewUrl, posterVersion, result }),
    })
    return () => controller.abort()
  }, [previewUrl, posterVersion])
  return current && current.url === previewUrl && current.posterVersion === posterVersion ? current.result : { state: 'loading' }
}

export function useInitialVideoSources(previewUrl: string | undefined, manifest: ManifestResult) {
  const [selected, setSelected] = useState<{ url: string; hls?: string; remux?: string }>()
  useEffect(() => {
    if (previewUrl === undefined || previewUrl === '' || selected?.url === previewUrl) return
    const choose = () => {
      const sources = manifest as Partial<MediaManifest>
      setSelected({ url: previewUrl, hls: sources.hls, remux: sources.remux })
    }
    if (manifest.state !== 'loading') {
      choose()
      return
    }
    const timer = setTimeout(choose, INITIAL_SOURCE_WAIT_MS)
    return () => clearTimeout(timer)
  }, [previewUrl, manifest, selected])
  return selected?.url === previewUrl ? selected : undefined
}
