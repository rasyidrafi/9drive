import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { File } from '@prisma/client'

export type ThumbnailCacheFile = Pick<
  File,
  'id' | 'userId' | 'connectedAccountId' | 'providerFileId' | 'updatedAt' | 'sizeBytes' | 'mimeType'
>

const VERSION = 'v1'
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024
const DEFAULT_MAX_ENTRIES = 5000
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024
// Temporary files abandoned by a crashed write are only reaped once stale,
// so eviction can never pull a file a concurrent writer is about to rename.
const STALE_TMP_MS = 60 * 60 * 1000
const ENTRY_NAME = /^v1-[0-9a-f]{64}\.webp$/
const TMP_NAME = /^\.v1-[0-9a-f]{64}\.webp\.tmp-/

interface Bounds {
  ttlMs: number
  maxBytes: number
  maxEntries: number
  maxEntryBytes: number
}

interface Inflight {
  controller: AbortController
  promise: Promise<Buffer>
  waiters: number
  settled: boolean
}

const inflight = new Map<string, Inflight>()
const evictions = new Map<string, Promise<void>>()
// Track a conservative upper bound between scans. Account for each write even
// when it replaces an existing file. A restart forces a fresh directory scan.
let usage: { dir: string; bytes: number; count: number; scanned: number } | undefined

function positiveIntEnv(name: string, fallback: number) {
  const raw = process.env[name]?.trim()
  if (!raw) return fallback
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function bounds(): Bounds {
  return {
    ttlMs: positiveIntEnv('THUMBNAIL_CACHE_TTL_MS', DEFAULT_TTL_MS),
    maxBytes: positiveIntEnv('THUMBNAIL_CACHE_MAX_BYTES', DEFAULT_MAX_BYTES),
    maxEntries: positiveIntEnv('THUMBNAIL_CACHE_MAX_ENTRIES', DEFAULT_MAX_ENTRIES),
    maxEntryBytes: positiveIntEnv('THUMBNAIL_CACHE_MAX_ENTRY_BYTES', DEFAULT_MAX_ENTRY_BYTES),
  }
}

// The cache is opt-in: without a directory configured, callers just produce.
function cacheDir(): string | null {
  const raw = process.env.THUMBNAIL_CACHE_DIR?.trim()
  return raw ? path.resolve(raw) : null
}

function abortReason(signal: AbortSignal) {
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function isWebP(data: Buffer) {
  return data.length >= 12
    && data[0] === 0x52 && data[1] === 0x49 && data[2] === 0x46 && data[3] === 0x46 // RIFF
    && data[8] === 0x57 && data[9] === 0x45 && data[10] === 0x42 && data[11] === 0x50 // WEBP
}

// Every identity and version field participates, so a hit can only ever serve
// the exact file version the caller already authorized and validated upstream.
function cacheKey(file: ThumbnailCacheFile) {
  const { updatedAt } = file
  const updated = updatedAt instanceof Date
    ? (Number.isNaN(updatedAt.getTime()) ? String(updatedAt.getTime()) : updatedAt.toISOString())
    : String(updatedAt ?? '')
  const material = [
    VERSION,
    String(file.id ?? ''),
    String(file.userId ?? ''),
    String(file.connectedAccountId ?? ''),
    String(file.providerFileId ?? ''),
    updated,
    String(file.sizeBytes ?? ''),
    String(file.mimeType ?? '').trim().toLowerCase(),
  ].join('\u001f')
  return `${VERSION}-${createHash('sha256').update(material).digest('hex')}.webp`
}

async function unlinkQuiet(filePath: string) {
  try {
    await fs.unlink(filePath)
  } catch {
    // Already gone or not removable; fail open.
  }
}

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  // Tighten a pre-existing directory, but never chmod a filesystem root.
  if (dir !== path.parse(dir).root) {
    try {
      await fs.chmod(dir, 0o700)
    } catch {
      // Best effort only.
    }
  }
}

// Any IO error, expiry, or corruption is a miss, never a failed request.
async function readCached(dir: string, filename: string, limit: Bounds): Promise<Buffer | null> {
  const filePath = path.join(dir, filename)
  try {
    const stat = await fs.lstat(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) {
      await unlinkQuiet(filePath)
      return null
    }
    if (stat.size > limit.maxEntryBytes || Date.now() - stat.mtimeMs > limit.ttlMs) {
      await unlinkQuiet(filePath)
      return null
    }
    const data = await fs.readFile(filePath)
    if (data.length > limit.maxEntryBytes || !isWebP(data)) {
      await unlinkQuiet(filePath)
      return null
    }
    // Refreshing mtime makes the TTL an idle TTL and keeps atime-based
    // ordering honest for eviction; failure to touch must not fail the hit.
    const now = new Date()
    try {
      await fs.utimes(filePath, now, now)
    } catch {
      // Best effort only.
    }
    return data
  } catch {
    return null
  }
}

interface Candidate {
  name: string
  size: number
  mtimeMs: number
}

// Bounded size and count, oldest first, plus expiry. Never throws.
async function evict(dir: string, limit: Bounds): Promise<void> {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return
  }
  const now = Date.now()
  const candidates: Candidate[] = []
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const filePath = path.join(dir, entry.name)
    try {
      const stat = await fs.stat(filePath)
      if (TMP_NAME.test(entry.name)) {
        if (now - stat.mtimeMs > STALE_TMP_MS) await unlinkQuiet(filePath)
        continue
      }
      if (!ENTRY_NAME.test(entry.name)) continue
      if (now - stat.mtimeMs > limit.ttlMs) {
        await unlinkQuiet(filePath)
        continue
      }
      candidates.push({ name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // Vanished or unreadable mid-scan; keep evicting the rest.
    }
  }
  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.name.localeCompare(b.name))
  let total = candidates.reduce((sum, candidate) => sum + candidate.size, 0)
  let count = candidates.length
  // Reclaim a little headroom at capacity rather than rescan thousands of
  // entries for every new photo. Small operator limits stay exact.
  const targetBytes = total > limit.maxBytes && limit.maxBytes >= 1024 * 1024 ? limit.maxBytes - Math.floor(limit.maxBytes / 20) : limit.maxBytes
  const targetCount = count > limit.maxEntries ? limit.maxEntries - Math.floor(limit.maxEntries / 20) : limit.maxEntries
  for (const candidate of candidates) {
    if (total <= targetBytes && count <= targetCount) break
    try {
      await fs.unlink(path.join(dir, candidate.name))
      total -= candidate.size
      count -= 1
    } catch {
      // Another writer may have removed it first; the next scan reconciles.
    }
  }
  usage = { dir, bytes: total, count, scanned: now }
}

// Serialize scans per directory so concurrent stores do not race deletions.
function scheduleEviction(dir: string, limit: Bounds, bytes: number): Promise<void> {
  const previous = evictions.get(dir) ?? Promise.resolve()
  const run = async () => {
    if (usage?.dir === dir) {
      usage.bytes += bytes
      usage.count++
      if (usage.bytes <= limit.maxBytes && usage.count <= limit.maxEntries &&
          Date.now() - usage.scanned < Math.min(limit.ttlMs, 60_000)) return
    }
    await evict(dir, limit)
  }
  const next = previous.then(run, run)
  evictions.set(dir, next)
  const cleanup = () => {
    if (evictions.get(dir) === next) evictions.delete(dir)
  }
  void next.then(cleanup, cleanup)
  return next
}

// Atomic publish: write a private temp file in the same directory, then rename
// over the destination. Readers only ever see nothing or the complete file.
async function persist(dir: string, filename: string, data: Buffer, limit: Bounds) {
  await ensureDir(dir)
  const finalPath = path.join(dir, filename)
  const tmpPath = path.join(
    dir,
    `.${filename}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  )
  let handle
  try {
    handle = await fs.open(tmpPath, 'wx', 0o600)
    await handle.writeFile(data)
    try {
      await handle.sync()
    } catch {
      // Durability of a cache entry is best effort.
    }
    await handle.close()
    handle = undefined
    await fs.rename(tmpPath, finalPath)
    try {
      await fs.chmod(finalPath, 0o600)
    } catch {
      // The temp file was already created 0600 and rename preserves it.
    }
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // Ignore.
      }
    }
    await unlinkQuiet(tmpPath)
  }
  await scheduleEviction(dir, limit, data.length)
}

function joinInflight(entry: Inflight, signal: AbortSignal): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortReason(signal))
      return
    }
    entry.waiters += 1
    let finished = false
    const finish = (settle: (value: Buffer) => void, value: Buffer, isAbort: boolean) => {
      if (finished) return
      finished = true
      signal.removeEventListener('abort', onAbort)
      entry.waiters -= 1
      // The producer signal only aborts once nobody is waiting for the result;
      // a single disconnecting caller must not cancel work for the others.
      if (isAbort && entry.waiters === 0 && !entry.settled) entry.controller.abort()
      settle(value)
    }
    const onAbort = () => finish(reject, abortReason(signal) as Buffer, true)
    signal.addEventListener('abort', onAbort, { once: true })
    entry.promise.then(
      (buffer) => finish(resolve, buffer, false),
      (error) => finish(reject, error, false),
    )
  })
}

/**
 * Return the generated WebP thumbnail for `file`, serving it from the private
 * disk cache when enabled and fresh, otherwise producing it exactly once per
 * key even under concurrency. `produce` must resolve with WebP bytes.
 *
 * The cache is disabled unless THUMBNAIL_CACHE_DIR is set, in which case
 * `produce` is called directly with the caller's signal. Disk failures never
 * fail the request: an unreadable cache falls back to `produce`, and a failed
 * store still returns the produced bytes. A caller whose signal aborts stops
 * waiting immediately; production is cancelled only when its last waiter goes.
 * Errors from `produce` itself propagate to every waiter and are not cached.
 */
export function cachedThumbnail(
  file: ThumbnailCacheFile,
  signal: AbortSignal,
  produce: (signal: AbortSignal) => Promise<Buffer>,
): Promise<Buffer> {
  const dir = cacheDir()
  if (!dir) return produce(signal)
  if (signal.aborted) return Promise.reject(abortReason(signal))

  const filename = cacheKey(file)
  const inflightKey = `${dir}\u0000${filename}`

  let entry = inflight.get(inflightKey)
  if (!entry) {
    const limit = bounds()
    const controller = new AbortController()
    entry = {
      controller,
      waiters: 0,
      settled: false,
      promise: null as unknown as Promise<Buffer>,
    }
    // Register before any await so concurrent callers join this entry instead
    // of racing their own cache reads and duplicate productions.
    inflight.set(inflightKey, entry)
    entry.promise = (async () => {
      const cached = await readCached(dir, filename, limit)
      if (cached) return cached
      if (controller.signal.aborted) throw abortReason(controller.signal)
      const produced = await produce(controller.signal)
      const data = Buffer.isBuffer(produced) ? produced : Buffer.from(produced)
      if (!controller.signal.aborted && data.length <= limit.maxEntryBytes && isWebP(data)) {
        try {
          await persist(dir, filename, data, limit)
        } catch {
          // Fail open: the produced bytes are still returned below.
        }
      }
      return data
    })()
    const cleanup = () => {
      entry!.settled = true
      if (inflight.get(inflightKey) === entry) inflight.delete(inflightKey)
    }
    // Handling both outcomes here also guarantees the shared promise can
    // never surface as an unhandled rejection after all waiters disconnect.
    entry.promise.then(cleanup, cleanup)
  }
  return joinInflight(entry, signal)
}
