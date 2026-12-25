import { useEffect, useState } from 'react'

export type MediaManifest = {
  state: 'pending' | 'ready' | 'failed' | 'original'
  image?: string
  hls?: string
  remux?: string
  storyboard?: string
  poster?: string
}
export type ManifestResult = MediaManifest | { state: 'loading' | 'unavailable' }

function directory(previewUrl: string): URL {
  const base = new URL(previewUrl, typeof document === 'undefined' ? 'http://localhost/' : document.baseURI)
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/`
  base.hash = ''
  return base
}

/** Manifest paths are relative to the preview endpoint, not the current page. */
export function resolveMediaResource(previewUrl: string, path: string): string | undefined {
  try {
    const url = new URL(path, directory(previewUrl))
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : undefined
  } catch { return undefined }
}

export function mediaManifestUrl(previewUrl: string): string {
  const base = directory(previewUrl)
  const result = new URL('media.json', base)
  // Preserve an existing preview query for the manifest request. Child paths
  // must carry their own authorization, including every HLS resource.
  result.search = base.search
  return result.href
}

function parseManifest(previewUrl: string, value: unknown): MediaManifest {
  if (!value || typeof value !== 'object' || !('state' in value) ||
      !['pending', 'ready', 'failed', 'original'].includes(String(value.state))) {
    throw new Error('Invalid media manifest')
  }
  const raw = value as Record<string, unknown>
  const result: MediaManifest = { state: raw.state as MediaManifest['state'] }
  for (const key of ['image', 'hls', 'remux', 'storyboard', 'poster'] as const) {
    if (typeof raw[key] === 'string' && raw[key]) result[key] = resolveMediaResource(previewUrl, raw[key])
  }
  return result
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason); return }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    function abort() { clearTimeout(timer); reject(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
  })
}

type PollOptions = {
  fetch?: typeof fetch
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
  attempts?: number
  timeoutMs?: number
}

/** Pending is bounded; navigation aborts both an in-flight fetch and its timer. */
export async function pollMediaManifest(previewUrl: string, signal: AbortSignal,
  onUpdate: (result: ManifestResult) => void, options: PollOptions = {}) {
  const request = options.fetch ?? fetch
  const wait = options.wait ?? delay
  const attempts = Math.max(1, Math.min(8, options.attempts ?? 4))
  let previous: Partial<MediaManifest> = {}
  for (let attempt = 0; attempt < attempts && !signal.aborted; attempt++) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, options.timeoutMs ?? 8000)
    let rejectAbort = () => {}
    const aborted = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(new DOMException('Media request cancelled', 'AbortError'))
      controller.signal.addEventListener('abort', rejectAbort, { once: true })
    })
    try {
      const read = async () => {
        const response = await request(mediaManifestUrl(previewUrl), {
          signal: controller.signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
        })
        if (!response.ok) throw new Error('Media manifest unavailable')
        return parseManifest(previewUrl, await response.json())
      }
      const current = await Promise.race([read(), aborted])
      if (signal.aborted || controller.signal.aborted) return
      // A pending response may already expose a poster. Keep it until the
      // terminal response, without ever retaining data across preview URLs.
      const result = { ...previous, ...current }
      previous = result
      onUpdate(result)
      if (result.state !== 'pending') return
    } catch {
      if (signal.aborted) return
      // A missing/old manifest must never prevent original playback.
      onUpdate(previous.poster ? { ...previous, state: 'failed' } : { state: 'unavailable' })
      return
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      controller.signal.removeEventListener('abort', rejectAbort)
    }
    if (attempt + 1 < attempts) {
      try { await wait(Math.min(4000, 1000 * 2 ** attempt), signal) } catch { return }
    }
  }
  if (!signal.aborted) onUpdate({ ...previous, state: 'failed' })
}

export function useMediaManifest(previewUrl?: string, posterVersion?: string | null): ManifestResult {
  const [current, setCurrent] = useState<{ url: string; result: ManifestResult }>()
  useEffect(() => {
    if (!previewUrl) return
    const controller = new AbortController()
    void pollMediaManifest(previewUrl, controller.signal, result => setCurrent({ url: previewUrl, result }))
    return () => controller.abort()
  }, [previewUrl, posterVersion])
  return current && current.url === previewUrl ? current.result : { state: 'loading' }
}

/** Decide once per open: a late HLS job must not interrupt healthy playback. */
export function useInitialVideoSources(previewUrl: string | undefined, manifest: ManifestResult) {
  const [selected, setSelected] = useState<{ url: string; hls?: string; remux?: string }>()
  useEffect(() => {
    if (!previewUrl || selected?.url === previewUrl) return
    const choose = () => {
      const sources = manifest as Partial<MediaManifest>
      setSelected({ url: previewUrl, hls: sources.hls, remux: sources.remux })
    }
    if (manifest.state !== 'loading') { choose(); return }
    const timer = setTimeout(choose, 200)
    return () => clearTimeout(timer)
  }, [previewUrl, manifest, selected])
  return selected?.url === previewUrl ? selected : undefined
}
