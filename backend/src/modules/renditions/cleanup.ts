import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, rmdir, stat } from 'node:fs/promises'
import path from 'node:path'
import type { File } from '@prisma/client'
import { artifactDirectory, directoryAgeMs, ensureRoot, jobDirectory, loadJob, readJson, readManifest, releaseSlot, renditionRoot, renditionVersion, setting, writeJsonAtomic, type RenditionKind } from './queue.js'

const hash = /^[a-f0-9]{64}$/
const orphanMs = () => setting('RENDITION_ORPHAN_MS', 15 * 60_000, 60_000, 24 * 60 * 60_000)

async function entries(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }) } catch { return [] }
}

/**
 * Playback users can retain an artifact across requests. The returned lease is
 * filesystem-backed, so a separate cleanup process sees it. Renew before its
 * bounded expiry and always release on session close. If no lease is held the
 * access grace period is only a best-effort protection, not an active session.
 */
export async function retainRendition(file: File, ttlMs = 60 * 60_000): Promise<{ renew: () => Promise<boolean>; release: () => Promise<void> } | undefined> {
  const root = renditionRoot()
  if (!root) return undefined
  const version = renditionVersion(file)
  const pinDir = path.join(root, 'pins', version)
  const guard = path.join(root, 'evicting', version)
  const pin = path.join(pinDir, randomUUID())
  const ttl = Number.isFinite(ttlMs) ? Math.max(60_000, Math.min(ttlMs, 24 * 60 * 60_000)) : 60 * 60_000
  let closed = false
  try {
    await mkdir(pinDir, { recursive: true, mode: 0o700 })
    const renew = async () => {
      try {
        if (closed) return false
        await writeJsonAtomic(pin, Date.now() + ttl)
        if (closed) { await rm(pin, { force: true }); return false }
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
      await rm(pin, { force: true }).catch(() => {})
      await rmdir(pinDir).catch(() => {}) // only if no other session is pinned
    } }
  } catch { return undefined }
}

// One expiring pin shared by every viewer of a version. No credentials or
// per-segment rows; a crashed tab stops renewing and releases it by expiry.
export async function refreshPlaybackPin(file: File): Promise<void> {
  const root = renditionRoot()
  if (!root) return
  const dir = path.join(root, 'pins', renditionVersion(file))
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await writeJsonAtomic(path.join(dir, 'playback'), Date.now() + 6 * 60_000)
}

async function hasLivePins(root: string, version: string, now: number): Promise<boolean> {
  const dir = path.join(root, 'pins', version)
  let live = false
  for (const entry of await entries(dir)) {
    if (!entry.isFile() || (entry.name !== 'playback' && !/^[a-f0-9-]{36}$/.test(entry.name))) continue
    const pin = path.join(dir, entry.name)
    // Pin files are tiny decimal expiry timestamps, not credentials.
    let expires = 0
    try { expires = Number(await readFile(pin, 'utf8')) } catch { /* expired */ }
    if (Number.isFinite(expires) && expires > now) live = true
    else await rm(pin, { force: true }).catch(() => {})
  }
  if (!live) await rmdir(dir).catch(() => {})
  return live
}

async function evict(root: string, version: string, graceMs: number): Promise<boolean> {
  const guard = path.join(root, 'evicting', version)
  try { await mkdir(guard, { mode: 0o700 }) } catch { return false }
  try {
    const target = path.join(root, 'artifacts', version)
    // Recheck after taking the eviction guard: a viewer may have just touched
    // or retained the item while the candidates were being sorted.
    if (await hasLivePins(root, version, Date.now()) || await directoryAgeMs(target) < graceMs) return false
    const trash = path.join(root, 'trash', `${version}-${randomUUID()}`)
    try { await rename(target, trash) } catch { return false }
    await rm(trash, { recursive: true, force: true }).catch(() => {})
    return true
  } finally { await rm(guard, { recursive: true, force: true }).catch(() => {}) }
}

/** One bounded eviction/repair pass; never visits or deletes provider originals. */
export async function cleanupRenditions(root: string, kind: RenditionKind): Promise<void> {
  await ensureRoot(root)
  await Promise.all(['pins', 'evicting'].map(dir => mkdir(path.join(root, dir), { recursive: true, mode: 0o700 })))
  // Exactly one worker runs each kind. Restrict recovery of jobs and scratch
  // to its own kind; the other kind may actively be transcoding.
  const jobs = path.join(root, 'jobs', kind)
  const failedTtl = setting('RENDITION_FAILED_TTL_MS', 24 * 60 * 60_000, 60_000, 30 * 24 * 60 * 60_000)
  for (const entry of await entries(jobs)) {
    if (!entry.isDirectory() || !hash.test(entry.name)) continue
    const dir = path.join(jobs, entry.name)
    const job = await loadJob(dir)
    if (!job && await directoryAgeMs(dir) > orphanMs()) await rm(dir, { recursive: true, force: true }).catch(() => {})
    else if (job?.status === 'failed') {
      await releaseSlot(root, job.slot, job.slotToken)
      if (Date.now() - job.updatedAt > failedTtl) await rm(dir, { recursive: true, force: true }).catch(() => {})
    }
  }
  for (const entry of await entries(path.join(root, 'scratch'))) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${kind}-`) || await directoryAgeMs(path.join(root, 'scratch', entry.name)) < orphanMs()) continue
    const version = entry.name.slice(kind.length + 1, kind.length + 65)
    if (!hash.test(version)) continue
    const job = await loadJob(jobDirectory(root, kind, version))
    if (job?.status !== 'running') await rm(path.join(root, 'scratch', entry.name), { recursive: true, force: true }).catch(() => {})
  }
  // Reclaim a reservation left by a crash between mkdir/slot/job or between
  // job completion and slot release. Young reservations may still be in use.
  for (const entry of await entries(path.join(root, 'slots'))) {
    if (!entry.isFile() || !/^\d+$/.test(entry.name)) continue
    const slotPath = path.join(root, 'slots', entry.name)
    if (await directoryAgeMs(slotPath) < orphanMs()) continue
    const value = await readJson(slotPath) as { kind?: string; version?: string; token?: string } | undefined
    if (!value || (value.kind !== 'image' && value.kind !== 'video') || !value.version || !hash.test(value.version) || !value.token) {
      await rm(slotPath, { force: true }).catch(() => {})
      continue
    }
    if (value.kind !== kind) continue
    const dir = jobDirectory(root, kind, value.version)
    const job = await loadJob(dir)
    // A job directory with no record can still be an API writer. Only reclaim
    // it after its own age also exceeds the orphan threshold.
    if (!job) {
      let exists = false
      try { await stat(dir); exists = true } catch { /* absent */ }
      if (exists && await directoryAgeMs(dir) < orphanMs()) continue
    }
    if (!job || job.slot !== Number(entry.name) || job.slotToken !== value.token || job.status === 'failed') await releaseSlot(root, Number(entry.name), value.token)
  }
  for (const entry of await entries(path.join(root, 'trash'))) {
    const target = path.join(root, 'trash', entry.name)
    if (await directoryAgeMs(target) > orphanMs()) await rm(target, { recursive: true, force: true }).catch(() => {})
  }
  for (const entry of await entries(path.join(root, 'evicting'))) {
    const target = path.join(root, 'evicting', entry.name)
    if (entry.isDirectory() && await directoryAgeMs(target) > orphanMs()) await rm(target, { recursive: true, force: true }).catch(() => {})
  }

  // Each worker can reach this pass. Serialize global quota decisions.
  const lock = path.join(root, 'locks', 'cleanup')
  try { await mkdir(lock, { mode: 0o700 }) } catch {
    // A crashed cleaner cannot hold the lock forever. Normal passes are short;
    // configure a larger orphan threshold for exceptionally large libraries.
    if (await directoryAgeMs(lock) > orphanMs()) await rm(lock, { recursive: true, force: true }).catch(() => {})
    return
  }
  try {
    const candidates: Array<{ version: string; bytes: number; age: number; invalid: boolean; account: string; cost: number }> = []
    const byAccount = new Map<string, number>()
    let total = 0
    for (const entry of await entries(path.join(root, 'artifacts'))) {
      if (!entry.isDirectory() || !hash.test(entry.name)) continue
      const dir = path.join(root, 'artifacts', entry.name)
      const manifest = await readManifest(dir, entry.name)
      // Corrupt/incomplete directories are not trusted and are recoverable.
      const bytes = manifest?.bytes ?? 0
      total += bytes
      const account = manifest?.account ?? ''
      byAccount.set(account, (byAccount.get(account) ?? 0) + bytes)
      candidates.push({ version: entry.name, bytes, age: await directoryAgeMs(dir), invalid: !manifest,
        account, cost: Math.min(manifest?.renderMs ?? 0, 60 * 60_000) })
    }
    // Give expensive encodes up to an hour of recency credit under pressure.
    candidates.sort((a, b) => (b.age - b.cost) - (a.age - a.cost) || b.bytes - a.bytes)
    const accountQuota = setting('RENDITION_ACCOUNT_MAX_BYTES', 0, 0, 10 * 1024 ** 4)
    const quota = setting('RENDITION_CACHE_MAX_BYTES', 20 * 1024 ** 3, 0, 10 * 1024 ** 4)
    const maxAge = setting('RENDITION_CACHE_MAX_AGE_MS', 30 * 24 * 60 * 60_000, 0, 3650 * 24 * 60 * 60_000)
    const grace = setting('RENDITION_EVICTION_GRACE_MS', 2 * 60 * 60_000, 0, 30 * 24 * 60 * 60_000)
    const batch = setting('RENDITION_CLEANUP_BATCH', 100, 1, 10_000)
    let removed = 0
    for (const item of candidates) {
      if (removed >= batch) break
      const used = byAccount.get(item.account) ?? 0
      if (!item.invalid && (!maxAge || item.age <= maxAge) && (!quota || total <= quota) && (!accountQuota || used <= accountQuota)) continue
      if (await evict(root, item.version, grace)) {
        total -= item.bytes
        byAccount.set(item.account, used - item.bytes)
        removed++
      }
    }
  } finally { await rm(lock, { recursive: true, force: true }).catch(() => {}) }
}
