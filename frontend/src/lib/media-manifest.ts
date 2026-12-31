import { useEffect, useState } from 'react'

import { readPlaybackTiers, type PlaybackTier } from './video-quality'
import { privateAssets, type PreviewAssets } from './video-index'

export type MediaManifest = PreviewAssets & {
  state: 'pending' | 'ready' | 'failed' | 'original'
  image?: string
  hls?: string
  remux?: string
  storyboard?: string
  poster?: string
  safeOriginal?: true
  qualities?: PlaybackTier[]
}
export type ManifestResult = MediaManifest | { state: 'loading' | 'unavailable' }

const MAX_POLL_ATTEMPTS = 8
const DEFAULT_POLL_ATTEMPTS = 4
const REQUEST_TIMEOUT_MS = 8000
const MAX_RETRY_DELAY_MS = 4000
const PENDING_RECHECK_MS = 10_000
const INITIAL_RETRY_DELAY_MS = 1000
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

function playbackPolicy({ safeOriginal, qualities }: Record<string, unknown>): Pick<MediaManifest, 'safeOriginal' | 'qualities'> {
  const tiers = readPlaybackTiers(qualities)
  return { ...(safeOriginal === true && { safeOriginal }), ...(tiers.length > 0 && { qualities: tiers }) }
}

function parseManifest(previewUrl: string, value: unknown): MediaManifest {
  if (value === null || typeof value !== 'object' || !('state' in value)) {
    throw new Error('Invalid media manifest')
  }
  const record = value as Record<string, unknown>
  const { state, image, hls, remux, storyboard, poster } = record
  if (state !== 'pending' && state !== 'ready' && state !== 'failed' && state !== 'original') {
    throw new Error('Invalid media manifest')
  }
  const resources = Object.entries({ image, hls, remux, storyboard, poster }).flatMap<
    [string, string | undefined]
  >(([key, path]) =>
    typeof path === 'string' && path !== '' ? [[key, resolveMediaResource(previewUrl, path)]] : [],
  )
  return { state, ...Object.fromEntries(resources), ...privateAssets(directory(previewUrl), value), ...playbackPolicy(record) }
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
      const result = { ...current, poster: current.poster ?? previous.poster }
      previous = result
      onUpdate(result)
      if (result.state !== 'pending') return result.state
    } catch {
      if (!signal.aborted) onUpdate(manifestFailure(previous))
      return
    }
    if (!(await waitForRetry(attempt, retry))) return
  }
  return previous.state
}

type ManifestIdentity = { posterVersion?: string | null; attempt?: number }

export function useMediaManifest(previewUrl?: string, { posterVersion, attempt = 0 }: ManifestIdentity = {}): ManifestResult {
  const [current, setCurrent] = useState<{ url: string; posterVersion?: string | null; attempt: number; result: ManifestResult }>()
  useEffect(() => {
    if (previewUrl === undefined || previewUrl === '') return
    const controller = new AbortController()
    const { signal } = controller
    async function followPreparation(url: string) {
      while (!signal.aborted) {
        const state = await pollMediaManifest({ previewUrl: url, signal, onUpdate: result => {
          setCurrent({ url, posterVersion, attempt, result })
        } })
        if (state !== 'pending') return
        await delay(PENDING_RECHECK_MS, signal).catch(() => undefined)
      }
    }
    void followPreparation(previewUrl)
    return () => controller.abort()
  }, [previewUrl, posterVersion, attempt])
  return current && current.url === previewUrl && current.posterVersion === posterVersion && current.attempt === attempt
    ? current.result : { state: 'loading' }
}

export function useVideoManifest(previewUrl?: string, posterVersion?: string | null) {
  const [attempt, setAttempt] = useState(0)
  const manifest = useMediaManifest(previewUrl, { posterVersion, attempt })
  return { manifest, retry: () => setAttempt(previous => previous + 1) }
}
