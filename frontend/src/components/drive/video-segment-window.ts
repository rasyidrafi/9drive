import { type BrowserArtifact, isBrowserArtifact, readBrowserArtifact, readVerifiedBody } from '@/lib/browser-artifact'
import type { PlaybackIndex } from '@/lib/video-index'
import { segmentName } from './video-playlist-index'

const windowLength = 3
const ttlMs = 35_000
const maxBytes = 33_554_432
const invalid = 'Video segment unavailable'

type Target = { name: string; first: number; height: number }
type Window = {
  names: Set<string>; until: number; controller: AbortController; readers: Set<AbortSignal>
  grants: Promise<Map<string, BrowserArtifact>>
}

function targetFor(url: string, { master, playback }: { master: string; playback: PlaybackIndex }) {
  const name = url.slice(url.lastIndexOf('/') + 1)
  const match = /^(\d{1,4})p-(?:init\.mp4|segment-(\d{4})\.m4s)$/.exec(name)
  if (!match || new URL(name, master).href !== url) return
  const height = Number(match[1])
  const first = Number(match.at(2) ?? 1)
  const tier = playback.variants?.find(item => item.height === height)
  if (tier && first > 0 && first <= tier.durations.length) return { name, first, height }
}

function namedArtifact(value: unknown): value is BrowserArtifact & { name: string } {
  return isBrowserArtifact(value) && 'name' in value && typeof value.name === 'string' && value.bytes <= maxBytes
}

async function requestGrants(url: URL, { signal, names, revision }: {
  signal: AbortSignal; names: Set<string>; revision: string
}) {
  const response = await fetch(url, { signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' })
  if (!response.ok) throw new Error(invalid)
  const payload = await response.json() as { revision?: unknown; items?: unknown }
  if (payload.revision !== revision || !Array.isArray(payload.items) || payload.items.length > names.size) throw new Error(invalid)
  const grants = new Map<string, BrowserArtifact>()
  for (const value of payload.items as unknown[]) {
    if (!namedArtifact(value) || !names.has(value.name) || grants.has(value.name)) throw new Error(invalid)
    grants.set(value.name, value)
  }
  return grants
}

function newWindow({ first, height }: Target, { master, revision }: { master: string; revision: string }): Window {
  const controller = new AbortController()
  const names = new Set([`${height}p-init.mp4`])
  for (let offset = 0; offset < windowLength; offset++) names.add(segmentName(height, first + offset))
  const url = new URL(`segments/${revision}/${height}/${first}`, master)
  const grants = requestGrants(url, { signal: controller.signal, names, revision })
  return { controller, names, grants, readers: new Set(), until: performance.now() + ttlMs }
}

async function getGrant(window: Window, { name, signal }: { name: string; signal: AbortSignal }) {
  window.readers.add(signal)
  const stop = () => {
    window.readers.delete(signal)
    if (!window.readers.size) window.controller.abort()
  }
  signal.addEventListener('abort', stop, { once: true })
  try {
    const grants = await window.grants
    signal.throwIfAborted()
    return grants.get(name)
  } catch (error) {
    if (!signal.aborted) window.controller.abort()
    throw error
  } finally {
    window.readers.delete(signal)
    signal.removeEventListener('abort', stop)
  }
}

async function readSegment(grant: BrowserArtifact, { url, signal }: { url: string; signal: AbortSignal }) {
  try {
    return await readBrowserArtifact(grant, { signal, limit: maxBytes })
  } catch {
    signal.throwIfAborted()
    // WHY: Re-authorize expired or replaced objects. Verify even the checked redirect against
    // WHY: the original revision so a seek cannot mix segments from different publications.
    const response = await fetch(url, { signal, credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
    return await readVerifiedBody(grant, { response, signal, limit: maxBytes })
  }
}

// WHY: The window belongs to exactly one attached player and one private preview capability.
export function segmentReader(master: string, playback: PlaybackIndex) {
  let current: Window | undefined
  return async (url: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    const target = targetFor(url, { master, playback })
    if (!target) return
    if (!current || current.controller.signal.aborted || !current.names.has(target.name) || current.until <= performance.now()) {
      current = newWindow(target, { master, revision: playback.revision })
    }
    const grant = await getGrant(current, { name: target.name, signal })
    if (!grant) return
    return (await readSegment(grant, { url, signal })).buffer
  }
}
