import { stat } from 'node:fs/promises'
import path from 'node:path'

// DESIGN: Window grants need only each tier's height and segment count. Full
// DESIGN: manifest validation happens on the slow path; this cache is keyed by
// DESIGN: the artifact directory and publication fingerprint so root changes,
// DESIGN: replacements and evictions invalidate it.

export type CompactTier = { height: number; segmentCount: number }
export type CompactPlayback = { job: string; tiers: CompactTier[] }
export type PlaybackFingerprint = { key: string; manifest: string }

const MAX_ENTRIES = 64
const MAX_ESTIMATED_BYTES = 1_048_576
const TTL_MS = 60_000
const ENTRY_OVERHEAD_BYTES = 96
const TIER_BYTES = 32
const SEGMENT_BYTES = 16

type Entry = { fingerprint: string; value: CompactPlayback; estimatedBytes: number; lastUsed: number }

const entries = new Map<string, Entry>()
const inflight = new Map<string, Promise<CompactPlayback | undefined>>()
let estimatedBytesTotal = 0

function estimate(value: CompactPlayback): number {
  let total = ENTRY_OVERHEAD_BYTES + value.tiers.length * TIER_BYTES
  for (const tier of value.tiers) total += tier.segmentCount * SEGMENT_BYTES
  return total
}

function drop(directory: string): void {
  const entry = entries.get(directory)
  if (entry === undefined) return
  entries.delete(directory)
  estimatedBytesTotal -= entry.estimatedBytes
}

export function cachedPlayback(directory: string, fingerprint: string): CompactPlayback | undefined {
  const entry = entries.get(directory)
  if (entry === undefined) return undefined
  if (entry.fingerprint !== fingerprint || Date.now() - entry.lastUsed > TTL_MS) {
    drop(directory)
    return undefined
  }
  entry.lastUsed = Date.now()
  entries.delete(directory)
  entries.set(directory, entry)
  return entry.value
}

export function storePlayback({ directory, fingerprint, value }: {
  directory: string; fingerprint: string; value: CompactPlayback
}): void {
  const estimated = estimate(value)
  if (estimated > MAX_ESTIMATED_BYTES) return
  drop(directory)
  entries.set(directory, { fingerprint, value, estimatedBytes: estimated, lastUsed: Date.now() })
  estimatedBytesTotal += estimated
  while (entries.size > MAX_ENTRIES || estimatedBytesTotal > MAX_ESTIMATED_BYTES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    drop(oldest)
  }
}

// WHY: Installing a publication renames a fresh directory over the artifact
// WHY: path and eviction renames it away, so directory and manifest inodes
// WHY: change on replacement; directory mtime catches local file changes and
// WHY: manifest metadata catches in-place manifest rewrites. The manifest-only
// WHY: stamp ignores intentional directory touch on read.
export async function playbackFingerprint(directory: string): Promise<PlaybackFingerprint | undefined> {
  try {
    const [dir, manifest] = await Promise.all([
      stat(directory),
      stat(path.join(directory, '.manifest.json')),
    ])
    if (!dir.isDirectory() || !manifest.isFile()) return undefined
    const manifestStamp = `${dir.ino}:${manifest.ino}:${manifest.size}:${manifest.mtimeMs}:${manifest.ctimeMs}`
    return { key: `${manifestStamp}:${dir.mtimeMs}:${dir.ctimeMs}`, manifest: manifestStamp }
  } catch {
    return undefined
  }
}

export function playbackOnce(
  key: string,
  load: () => Promise<CompactPlayback | undefined>,
): Promise<CompactPlayback | undefined> {
  const pending = inflight.get(key)
  if (pending !== undefined) return pending
  const promise = load()
  inflight.set(key, promise)
  const settle = () => {
    if (inflight.get(key) === promise) inflight.delete(key)
  }
  void promise.then(settle, settle)
  return promise
}
