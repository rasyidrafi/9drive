import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { File } from '@prisma/client'
import { artifactStamp, loadCleanupState, saveCleanupState, scanCleanupArtifacts, type CleanupState, type IndexedArtifact } from './cleanup-index.js'
import { readReceipt } from './remote-artifacts.js'
import { artifactDirectory, directoryAgeMs, ensureRoot, jobDirectory, loadJob, readJson, readManifest, releaseSlot, renditionRoot, renditionVersion, setting, writeJsonAtomic, type RenditionKind } from './queue.js'

const hash = /^[a-f0-9]{64}$/
const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
const ORPHAN_MINUTES = 15
const PLAYBACK_PIN_MINUTES = 6
const RETENTION_DAYS = 30
const MAX_CACHE_AGE_DAYS = 3650
const DEFAULT_ORPHAN_MS = ORPHAN_MINUTES * MINUTE_MS
const PLAYBACK_PIN_MS = PLAYBACK_PIN_MINUTES * MINUTE_MS
const RETENTION_MS = RETENTION_DAYS * DAY_MS
const MAX_CACHE_AGE_MS = MAX_CACHE_AGE_DAYS * DAY_MS
const DEFAULT_EVICTION_GRACE_MS = 2 * HOUR_MS
const MAX_QUOTA_BYTES = 10_995_116_277_760
const DEFAULT_QUOTA_BYTES = 21_474_836_480
const DEFAULT_CLEANUP_BATCH = 100
const MAX_CLEANUP_BATCH = 10_000
const VERSION_LENGTH = 64
const orphanMs = () => setting('RENDITION_ORPHAN_MS', { fallback: DEFAULT_ORPHAN_MS, min: MINUTE_MS, max: DAY_MS })

async function entries(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }) } catch { return [] }
}

// DESIGN: Filesystem leases let a separate cleanup process see active playback sessions.
// DESIGN: Renew before expiry and release on close; without a lease, grace is only best effort.
export async function retainRendition(file: File, ttlMs = HOUR_MS): Promise<{ renew: () => Promise<boolean>; release: () => Promise<void> } | undefined> {
  const root = renditionRoot()
  if (root === undefined) return undefined
  const version = renditionVersion(file)
  const pinDir = path.join(root, 'pins', version)
  const guard = path.join(root, 'evicting', version)
  const pin = path.join(pinDir, randomUUID())
  const ttl = Number.isFinite(ttlMs) ? Math.max(MINUTE_MS, Math.min(ttlMs, DAY_MS)) : HOUR_MS
  let closed = false
  const isClosed = () => closed
  try {
    await mkdir(pinDir, { recursive: true, mode: 0o700 })
    const renew = async () => {
      try {
        if (isClosed()) return false
        await writeJsonAtomic(pin, Date.now() + ttl)
        if (isClosed()) { await rm(pin, { force: true }); return false }
        try { await stat(guard); await rm(pin, { force: true }); return false } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        if (!await readManifest(artifactDirectory(file), version)) { await rm(pin, { force: true }); return false }
        return true
      } catch { return false }
    }
    if (!await renew()) return undefined
    return { renew, release: async () => {
      closed = true
      await rm(pin, { force: true }).catch(() => undefined)
      await rmdir(pinDir).catch(() => undefined) // WHY: Only succeeds if no other session is pinned.
    } }
  } catch { return undefined }
}

// WHY: One expiring pin shared by every viewer of a version. No credentials or
// WHY: per-segment rows; a crashed tab stops renewing and releases it by expiry.
export async function refreshPlaybackPin(file: File): Promise<void> {
  const root = renditionRoot()
  if (root === undefined) return
  const dir = path.join(root, 'pins', renditionVersion(file))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeJsonAtomic(path.join(dir, 'playback'), Date.now() + PLAYBACK_PIN_MS)
}

async function hasLivePins(root: string, { version, now }: { version: string; now: number }): Promise<boolean> {
  const dir = path.join(root, 'pins', version)
  let live = false
  for (const entry of await entries(dir)) {
    if (!entry.isFile() || (entry.name !== 'playback' && !/^[a-f0-9-]{36}$/.test(entry.name))) continue
    const pin = path.join(dir, entry.name)
    // WHY: Pin files are tiny decimal expiry timestamps, not credentials.
    let expires = 0
    try { expires = Number(await readFile(pin, 'utf8')) } catch { /* WHY: An unreadable pin is expired. */ }
    if (Number.isFinite(expires) && expires > now) live = true
    else await rm(pin, { force: true }).catch(() => undefined)
  }
  if (!live) await rmdir(dir).catch(() => undefined)
  return live
}

// WHY: Only a receipt we actually issued can invalidate a publication. Arbitrary segment names cannot trigger rebuilds.
export async function discardStaleRendition(file: File, observation: { name: string; key: string }) {
  const root = renditionRoot()
  if (root === undefined) return
  const version = renditionVersion(file)
  const guard = path.join(root, 'evicting', version)
  await mkdir(path.dirname(guard), { recursive: true, mode: 0o700 })
  try { await mkdir(guard, { mode: 0o700 }) } catch { return }
  try {
    const directory = artifactDirectory(file)
    if (!await readManifest(directory, version)) return
    const receipt = await readReceipt(directory, { name: observation.name, maxBytes: Number.MAX_SAFE_INTEGER })
    if (receipt.key !== observation.key) return
    const retired = path.join(root, 'trash', `${version}-${randomUUID()}`)
    await mkdir(path.dirname(retired), { recursive: true, mode: 0o700 })
    await rename(directory, retired)
    await rm(retired, { recursive: true, force: true }).catch(() => undefined)
  } finally { await rmdir(guard).catch(() => undefined) }
}

async function evict(root: string, { version, graceMs, expectedStamp }: {
  version: string; graceMs: number; expectedStamp: string
}): Promise<boolean> {
  const guard = path.join(root, 'evicting', version)
  try { await mkdir(guard, { mode: 0o700 }) } catch { return false }
  try {
    const target = path.join(root, 'artifacts', version)
    // WHY: Recheck after taking the eviction guard: a viewer may have just touched
    // WHY: A viewer may also retain it while the candidates are being sorted.
    if (await hasLivePins(root, { version, now: Date.now() }) || await directoryAgeMs(target) < graceMs) return false
    // WHY: A stale index entry must never retire a replacement publication.
    if ((await artifactStamp(target))?.manifestStamp !== expectedStamp) return false
    const trash = path.join(root, 'trash', `${version}-${randomUUID()}`)
    try { await rename(target, trash) } catch { return false }
    await rm(trash, { recursive: true, force: true }).catch(() => undefined)
    return true
  } finally { await rm(guard, { recursive: true, force: true }).catch(() => undefined) }
}

async function repairJobs(root: string, kind: RenditionKind) {
  // WHY: Exactly one worker runs each kind. Restrict recovery of jobs and scratch
  // WHY: The other kind may actively be transcoding.
  const jobs = path.join(root, 'jobs', kind)
  const failedTtl = setting('RENDITION_FAILED_TTL_MS', { fallback: DAY_MS, min: MINUTE_MS, max: RETENTION_MS })
  for (const entry of await entries(jobs)) {
    if (!entry.isDirectory() || !hash.test(entry.name)) continue
    const dir = path.join(jobs, entry.name)
    const job = await loadJob(dir)
    if (!job && await directoryAgeMs(dir) > orphanMs()) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    else if (job?.status === 'failed') {
      await releaseSlot(root, { slot: job.slot, token: job.slotToken })
      if (Date.now() - job.updatedAt > failedTtl) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}

async function repairScratch(root: string, kind: RenditionKind) {
  for (const entry of await entries(path.join(root, 'scratch'))) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${kind}-`) || await directoryAgeMs(path.join(root, 'scratch', entry.name)) < orphanMs()) continue
    const versionStart = kind.length + 1
    const version = entry.name.slice(versionStart, versionStart + VERSION_LENGTH)
    if (!hash.test(version)) continue
    const job = await loadJob(jobDirectory(root, { kind, version }))
    if (job?.status !== 'running') await rm(path.join(root, 'scratch', entry.name), { recursive: true, force: true }).catch(() => undefined)
  }
}

type Reservation = { kind?: string; version?: string | null; token?: string | null }

function isValidReservation(value: Reservation | undefined): value is { kind: RenditionKind; version: string; token: string } {
  return value !== undefined && (value.kind === 'image' || value.kind === 'video') &&
    value.version != null && hash.test(value.version) && value.token != null && value.token !== ''
}

// WHY: A job directory with no record can still belong to an API writer.
async function isYoungJobDirectory(dir: string): Promise<boolean> {
  try { await stat(dir) } catch { return false }
  return await directoryAgeMs(dir) < orphanMs()
}

function ownsReservation(job: Awaited<ReturnType<typeof loadJob>>, { slot, token }: { slot: number; token: string }): boolean {
  return !!job && job.slot === slot && job.slotToken === token && job.status !== 'failed'
}

async function repairReservations(root: string, kind: RenditionKind) {
  // WHY: Reclaim a reservation left by a crash between mkdir/slot/job or between
  // WHY: Job completion can also leave a slot behind; young reservations may still be in use.
  for (const entry of await entries(path.join(root, 'slots'))) {
    if (!entry.isFile() || !/^\d+$/.test(entry.name)) continue
    const slotPath = path.join(root, 'slots', entry.name)
    if (await directoryAgeMs(slotPath) < orphanMs()) continue
    const value = await readJson(slotPath) as Reservation | undefined
    if (!isValidReservation(value)) {
      await rm(slotPath, { force: true }).catch(() => undefined)
      continue
    }
    if (value.kind !== kind) continue
    const dir = jobDirectory(root, { kind, version: value.version })
    const job = await loadJob(dir)
    if (!job && await isYoungJobDirectory(dir)) continue
    const slot = Number(entry.name)
    if (!ownsReservation(job, { slot, token: value.token })) await releaseSlot(root, { slot, token: value.token })
  }
}

async function clearAbandonedEvictions(root: string) {
  for (const entry of await entries(path.join(root, 'trash'))) {
    const target = path.join(root, 'trash', entry.name)
    if (await directoryAgeMs(target) > orphanMs()) await rm(target, { recursive: true, force: true }).catch(() => undefined)
  }
  for (const entry of await entries(path.join(root, 'evicting'))) {
    const target = path.join(root, 'evicting', entry.name)
    if (entry.isDirectory() && await directoryAgeMs(target) > orphanMs()) await rm(target, { recursive: true, force: true }).catch(() => undefined)
  }

}

function exceedsLimit(value: number, limit: number): boolean {
  return limit !== 0 && !(value <= limit)
}

type QuotaLimits = { accountQuota: number; quota: number; maxAge: number; grace: number; batch: number }
type QuotaUsage = { byAccount: Map<string, number>; remaining: number }
type IndexedEntry = [string, IndexedArtifact]

type EvictOutcome = { removed: boolean; changed: boolean }

function quotaLimits(): QuotaLimits {
  return {
    accountQuota: setting('RENDITION_ACCOUNT_MAX_BYTES', { fallback: 0, min: 0, max: MAX_QUOTA_BYTES }),
    quota: setting('RENDITION_CACHE_MAX_BYTES', { fallback: DEFAULT_QUOTA_BYTES, min: 0, max: MAX_QUOTA_BYTES }),
    maxAge: setting('RENDITION_CACHE_MAX_AGE_MS', { fallback: RETENTION_MS, min: 0, max: MAX_CACHE_AGE_MS }),
    grace: setting('RENDITION_EVICTION_GRACE_MS', { fallback: DEFAULT_EVICTION_GRACE_MS, min: 0, max: RETENTION_MS }),
    batch: setting('RENDITION_CLEANUP_BATCH', { fallback: DEFAULT_CLEANUP_BATCH, min: 1, max: MAX_CLEANUP_BATCH }),
  }
}

function quotaUsage(records: Map<string, IndexedArtifact>): QuotaUsage {
  let total = 0
  const byAccount = new Map<string, number>()
  for (const item of records.values()) {
    total += item.bytes
    byAccount.set(item.account, (byAccount.get(item.account) ?? 0) + item.bytes)
  }
  return { byAccount, remaining: total }
}

function ageAt(now: number, mtimeMs: number): number {
  return Math.max(0, now - mtimeMs)
}

function accountBytes(item: IndexedArtifact, usage: QuotaUsage): number {
  return usage.byAccount.get(item.account) ?? 0
}

function exceedsQuota(item: IndexedArtifact, { usage, limits }: { usage: QuotaUsage; limits: QuotaLimits }): boolean {
  return exceedsLimit(usage.remaining, limits.quota) || exceedsLimit(accountBytes(item, usage), limits.accountQuota)
}

function isEvictionCandidate(item: IndexedArtifact, { now, usage, limits }: {
  now: number; usage: QuotaUsage; limits: QuotaLimits
}): boolean {
  return item.invalid || exceedsLimit(ageAt(now, item.mtimeMs), limits.maxAge) || exceedsQuota(item, { usage, limits })
}

function evictionOrder(now: number): (first: IndexedEntry, second: IndexedEntry) => number {
  return ([, first], [, second]) =>
    (ageAt(now, second.mtimeMs) - second.renderMs) - (ageAt(now, first.mtimeMs) - first.renderMs) || second.bytes - first.bytes
}

async function verifyExpired(root: string, { version, item, now, maxAge }: {
  version: string; item: IndexedArtifact; now: number; maxAge: number
}): Promise<{ evict: boolean; changed: boolean }> {
  // WHY: A touch after indexing must not let a stale mtime expire a live rendition.
  const currentAge = await directoryAgeMs(path.join(root, 'artifacts', version))
  if (exceedsLimit(currentAge, maxAge)) return { evict: true, changed: false }
  const currentMtimeMs = now - currentAge
  if (currentMtimeMs === item.mtimeMs) return { evict: false, changed: false }
  item.mtimeMs = currentMtimeMs
  return { evict: false, changed: true }
}

async function evictCandidate(root: string, { version, item, state, usage, limits, now }: {
  version: string; item: IndexedArtifact; state: CleanupState; usage: QuotaUsage; limits: QuotaLimits; now: number
}): Promise<EvictOutcome> {
  const expired = exceedsLimit(ageAt(now, item.mtimeMs), limits.maxAge)
  const overQuota = exceedsQuota(item, { usage, limits })
  if (!item.invalid && !expired && !overQuota) return { removed: false, changed: false }
  if (expired && !item.invalid && !overQuota) {
    const check = await verifyExpired(root, { version, item, now, maxAge: limits.maxAge })
    if (!check.evict) return { removed: false, changed: check.changed }
  }
  if (!await evict(root, { version, graceMs: limits.grace, expectedStamp: item.manifestStamp })) {
    return { removed: false, changed: false }
  }
  usage.remaining -= item.bytes
  usage.byAccount.set(item.account, accountBytes(item, usage) - item.bytes)
  state.records.delete(version)
  return { removed: true, changed: true }
}

async function enforceQuotas(root: string, state: CleanupState): Promise<boolean> {
  const limits = quotaLimits()
  const now = Date.now()
  const usage = quotaUsage(state.records)
  // WHY: Only items currently over a limit can become eligible as bytes are freed;
  // WHY: filtering first preserves the existing oldest-first order among them.
  const candidates = [...state.records.entries()].filter(([, item]) =>
    isEvictionCandidate(item, { now, usage, limits }))
  // WHY: Give expensive encodes up to an hour of recency credit under pressure.
  candidates.sort(evictionOrder(now))
  let removed = 0
  let changed = false
  for (const [version, item] of candidates) {
    if (removed >= limits.batch) break
    const outcome = await evictCandidate(root, { version, item, state, usage, limits, now })
    if (outcome.changed) changed = true
    if (outcome.removed) removed++
  }
  return changed
}

// DESIGN: One bounded eviction/repair pass; never visits or deletes provider originals.
export async function cleanupRenditions(root: string, kind: RenditionKind): Promise<void> {
  await ensureRoot(root)
  await Promise.all(['pins', 'evicting'].map(dir => mkdir(path.join(root, dir), { recursive: true, mode: 0o700 })))
  await repairJobs(root, kind)
  await repairScratch(root, kind)
  await repairReservations(root, kind)
  await clearAbandonedEvictions(root)
  // WHY: Each worker can reach this pass. Serialize global quota decisions.
  const lock = path.join(root, 'locks', 'cleanup')
  try { await mkdir(lock, { mode: 0o700 }) } catch {
    // WHY: A crashed cleaner cannot hold the lock forever. Normal passes are short;
    // WHY: Configure a larger orphan threshold for exceptionally large libraries.
    if (await directoryAgeMs(lock) > orphanMs()) await rm(lock, { recursive: true, force: true }).catch(() => undefined)
    return
  }
  try {
    const state = await loadCleanupState(root)
    let changed = await scanCleanupArtifacts(root, state)
    if (await enforceQuotas(root, state)) changed = true
    if (changed) await saveCleanupState(root, state)
  } finally { await rm(lock, { recursive: true, force: true }).catch(() => undefined) }
}
