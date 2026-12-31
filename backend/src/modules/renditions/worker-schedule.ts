import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import {
  jobDirectory,
  loadJob,
  readJson,
  releaseSlot,
  writeJsonAtomic,
  type Job,
  type RenditionKind,
} from './queue.js'
import { isVersionDirectory, list } from './worker-fs.js'
import { attemptsLimit, staleWorkerLockMs } from './worker-settings.js'
import type { JobCandidate, WorkerLock } from './worker-types.js'

type RecoveryOptions = { kind: RenditionKind; owns?: () => Promise<boolean> }

const FOREGROUND_CANDIDATE_SCORE = 4
const MAX_BACKGROUND_SCORE = FOREGROUND_CANDIDATE_SCORE - 1
const CANDIDATE_AGING_INTERVAL_MS = 60_000

async function recoverRunningEntry(
  root: string,
  options: RecoveryOptions & { version: string },
): Promise<void> {
  const dir = jobDirectory(root, options)
  const job = await loadJob(dir)
  if (
    job === undefined ||
    job.kind !== options.kind ||
    job.version !== options.version ||
    job.status !== 'running'
  )
    return
  if (options.owns && !(await options.owns())) return
  job.updatedAt = Date.now()
  job.status = job.attempts >= attemptsLimit() ? 'failed' : 'queued'
  job.availableAt = Date.now()
  await writeJsonAtomic(path.join(dir, 'job.json'), job)
  if (job.status === 'failed') await releaseSlot(root, { slot: job.slot, token: job.slotToken })
}

export async function recoverRunningJobs(root: string, options: RecoveryOptions): Promise<void> {
  const { kind, owns } = options
  for (const entry of await list(path.join(root, 'jobs', kind))) {
    if (owns && !(await owns())) return
    if (!isVersionDirectory(entry)) continue
    await recoverRunningEntry(root, { ...options, version: entry.name })
  }
}

export async function hasForegroundMarker(dir: string): Promise<boolean> {
  try {
    await stat(path.join(dir, 'foreground'))
    return true
  } catch {
    return false
  }
}

async function loadCandidate(options: {
  root: string
  kind: RenditionKind
  version: string
}): Promise<JobCandidate | undefined> {
  const dir = jobDirectory(options.root, options)
  const job = await loadJob(dir)
  if (
    job === undefined ||
    job.kind !== options.kind ||
    job.version !== options.version ||
    job.status !== 'queued' ||
    job.availableAt > Date.now()
  )
    return undefined
  return { job, foreground: await hasForegroundMarker(dir) }
}

function compareCandidates(first: JobCandidate, second: JobCandidate): number {
  const now = Date.now()
  const score = (candidate: JobCandidate) => candidate.foreground
    ? FOREGROUND_CANDIDATE_SCORE
    : Math.min(candidate.job.kind === 'video' ? MAX_BACKGROUND_SCORE : FOREGROUND_CANDIDATE_SCORE, Math.floor(Math.max(0, now - candidate.job.createdAt) / CANDIDATE_AGING_INTERVAL_MS))
  const difference = score(second) - score(first)
  if (difference !== 0) return difference
  return first.job.createdAt - second.job.createdAt
}

export async function nextRenditionJob(
  root: string,
  kind: RenditionKind,
): Promise<Job | undefined> {
  const candidates: JobCandidate[] = []
  for (const entry of await list(path.join(root, 'jobs', kind))) {
    if (!isVersionDirectory(entry)) continue
    const candidate = await loadCandidate({ root, kind, version: entry.name })
    if (candidate === undefined) continue
    candidates.push(candidate)
  }
  candidates.sort(compareCandidates)
  return candidates[0]?.job
}

function workerLockDirectory(root: string, kind: RenditionKind): string {
  return path.join(root, 'locks', `worker-${kind}`)
}

async function clearStaleWorkerLock(root: string, kind: RenditionKind): Promise<void> {
  const lock = workerLockDirectory(root, kind)
  try {
    const age = Date.now() - (await stat(lock)).mtimeMs
    const stale = staleWorkerLockMs()
    if (age > stale) {
      const old = path.join(root, 'trash', `worker-lock-${kind}-${randomUUID()}`)
      await rename(lock, old)
      await rm(old, { recursive: true, force: true })
    }
  } catch {
    return
  }
}

export async function acquireWorkerLock(
  root: string,
  kind: RenditionKind,
): Promise<WorkerLock | undefined> {
  const lock = workerLockDirectory(root, kind)
  try {
    await mkdir(lock, { mode: 0o700 })
  } catch {
    await clearStaleWorkerLock(root, kind)
    return undefined
  }
  const token = randomUUID()
  try {
    await writeJsonAtomic(path.join(lock, 'owner.json'), { token })
  } catch (error) {
    await rm(lock, { recursive: true, force: true })
    throw error
  }
  const owns = async () => {
    const owner = (await readJson(path.join(lock, 'owner.json'))) as { token?: string } | undefined
    return owner?.token === token
  }
  return {
    owns,
    heartbeat: async () => {
      if (!(await owns())) return false
      try {
        const now = new Date()
        await utimes(lock, now, now)
        return await owns()
      } catch {
        return false
      }
    },
    release: async () => {
      if (await owns()) await rm(lock, { recursive: true, force: true })
    },
  }
}
