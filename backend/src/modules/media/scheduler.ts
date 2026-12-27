import type { File, MediaJob, MediaPolicy } from '@prisma/client'
import { workerTransaction } from '../workers/runtime.js'
import { assertWorker, builtinStatus } from './auth.js'
import { profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import { addMs, databaseTime, denied, grantLease, isBuiltin, isCurrentJobSource, lockWorker, recoverExpired, type Tx } from './scheduler-lease.js'
import { builtinTaskSlots, formats, FRESH_MS, hasCooldown, isReady, MAX_ATTEMPTS, nextCandidates, PAGE_SIZE, permitted, preferenceContext, routing, supports, type Candidate } from './scheduler-routing.js'
import { isMediaTask, mediaGrants, mediaTasks, type MediaClaim, type MediaTask, type WorkerIdentity } from './types.js'
import { sourceVersion } from './version.js'

export { checkLease, fail, renew, resetFailures } from './scheduler-lease.js'

type Id = { id: string }
type Capacity = { tasks: MediaTask[]; available: string[]; capacity: number }
type ClaimSearch = { worker: WorkerIdentity; builtin: boolean; now: Date; tasks: MediaTask[]; available: string[] }
type ClaimTurn = { result: MediaClaim | null; nextCursor?: Candidate | null }

const MAX_CLAIM_CURSORS = 1024
const CURSOR_TTL_MS = 120_000
const cursors = new Map<string, { after: Candidate; seenAt: number }>()

async function policyLock(tx: Tx, userId: string): Promise<MediaPolicy> {
  /* WHY: Lock even an absent policy so a concurrent admin change cannot race a lease granted under defaults. */
  await tx.$executeRaw`
    INSERT INTO media_policies (userId) VALUES (${userId})
    ON DUPLICATE KEY UPDATE userId = VALUES(userId)
  `
  return await tx.mediaPolicy.findUniqueOrThrow({ where: { userId } })
}

async function workerCapacity(tx: Tx, { worker, now, builtin }: Pick<ClaimSearch, 'worker' | 'now' | 'builtin'>): Promise<Capacity | null> {
  if (builtin) {
    const state = builtinStatus()
    const runtime = await tx.mediaRuntime.findUniqueOrThrow({ where: { id: 'builtin' } })
    if (!state.online || hasCooldown(runtime.cooldownUntil, now)) return null
    return { tasks: [...mediaTasks], available: formats(state.formats), capacity: state.capacity }
  }
  const row = await tx.registeredWorker.findUnique({ where: { id: worker.id }, select: {
    grants: true, mediaHeartbeatAt: true, mediaCooldownUntil: true, mediaFormats: true, mediaCapacity: true, maxConcurrency: true,
  } })
  const tasks = row ? mediaGrants(row.grants) : []
  if (!row || !tasks.length) throw denied()
  await assertWorker(tx, { worker, task: tasks[0] })
  if (!row.mediaHeartbeatAt || row.mediaHeartbeatAt <= addMs(now, -FRESH_MS) ||
      hasCooldown(row.mediaCooldownUntil, now)) return null
  return { tasks, available: formats(row.mediaFormats), capacity: Math.min(row.mediaCapacity, row.maxConcurrency) }
}

async function claimSearch(tx: Tx, worker: WorkerIdentity): Promise<ClaimSearch | null> {
  await lockWorker(tx, worker)
  const now = await databaseTime(tx)
  const builtin = isBuiltin(worker)
  const limits = await workerCapacity(tx, { worker, now, builtin })
  if (!limits || limits.capacity <= 0 || !limits.available.length) return null
  const active = await tx.mediaJob.groupBy({ by: ['task'],
    where: { workerId: worker.id, status: 'leased', leaseExpiresAt: { gt: now } }, _count: { _all: true } })
  if (active.reduce((count, row) => count + row._count._all, 0) >= limits.capacity) return null
  const tasks = builtin
    ? limits.tasks.filter(task => (active.find(row => row.task === task)?._count._all ?? 0) < builtinTaskSlots(task))
    : limits.tasks
  return tasks.length ? { worker, builtin, now, tasks, available: limits.available } : null
}

async function candidatePage(tx: Tx, search: ClaimSearch): Promise<Candidate[]> {
  const saved = cursors.get(search.worker.id)
  const after = saved && Date.now() - saved.seenAt < CURSOR_TTL_MS ? saved.after : undefined
  const page = await nextCandidates(tx, { ...search, after })
  return !page.length && after ? await nextCandidates(tx, search) : page
}

/* WHY: A reverted replacement can make stale generations current again; skip rather than permanently cancel them. */
function hasCandidateSource(source: File | undefined, candidate: Candidate): boolean {
  return !!source && source.userId === candidate.userId && source.status === 'active' && !source.deletedAt &&
    taskFor(source.mimeType) === candidate.task && sourceVersion(source) === candidate.sourceVersion
}

function isClaimableJob(job: MediaJob | null, { candidate, tasks, time }: { candidate: Candidate; tasks: MediaTask[]; time: Date }): job is MediaJob & { task: MediaTask } {
  if (!job || job.fileId !== candidate.fileId || job.userId !== candidate.userId) return false
  return job.status === 'queued' && !(job.attempt >= MAX_ATTEMPTS) && !(job.availableAt > time) &&
    job.profileVersion === profileVersion && isMediaTask(job.task) && tasks.includes(job.task)
}

/* WHY: Lock file before job, matching deletion/cascade and lease actions. A blocked preference must not monopolize a job. */
async function lockCandidateFile(tx: Tx, candidate: Candidate): Promise<boolean> {
  const files = await tx.$queryRaw<Id[]>`
    SELECT id FROM files WHERE id = ${candidate.fileId} AND user_id = ${candidate.userId} FOR SHARE SKIP LOCKED
  `
  return files.length !== 0
}

async function claimLockedCandidate(tx: Tx, { candidate, search }: { candidate: Candidate; search: ClaimSearch }): Promise<MediaClaim | null> {
  const locked = await tx.$queryRaw<Id[]>`SELECT id FROM media_jobs WHERE id = ${candidate.id} FOR UPDATE SKIP LOCKED`
  if (locked.length === 0) return null
  const job = await tx.mediaJob.findUnique({ where: { id: candidate.id }, include: { file: true } })
  const policy = await policyLock(tx, candidate.userId)
  const time = await databaseTime(tx)
  const { worker, builtin, tasks, available } = search
  if (!isClaimableJob(job, { candidate, tasks, time })) return null
  const current = routing(policy, job.task)
  if (!current.enabled || !permitted(current.route, { builtin, id: worker.id }) || !supports(available, job.file.mimeType)) return null
  if (!isCurrentJobSource(job)) return null
  const profile = { userId: job.userId, task: job.task, mimeType: job.file.mimeType, route: current.route, availableAt: job.availableAt }
  /* WHY: Re-read preference after locking the candidate, before granting the lease. */
  const state = await preferenceContext(tx, { builtin, page: [profile], now: time })
  if (!isReady(profile, { builtin, state, now: time })) return null
  return await grantLease(tx, { worker, job })
}

async function claimPage(tx: Tx, search: ClaimSearch): Promise<ClaimTurn> {
  const page = await candidatePage(tx, search)
  if (!page.length) return { result: null, nextCursor: null }
  const { builtin, now } = search
  const state = await preferenceContext(tx, { builtin, page, now })
  const sources = await tx.file.findMany({ where: { id: { in: page.map(candidate => candidate.fileId) } } })
  const byId = new Map(sources.map(file => [file.id, file]))
  for (const candidate of page) {
    if (!isReady(candidate, { builtin, state, now }) || !hasCandidateSource(byId.get(candidate.fileId), candidate)) continue
    if (!await lockCandidateFile(tx, candidate)) continue
    const result = await claimLockedCandidate(tx, { candidate, search })
    return result ? { result, nextCursor: null } : { result: null }
  }
  return { result: null, nextCursor: page.length === PAGE_SIZE ? page.at(-1) : null }
}

/* WHY: Advance past an entirely blocked page without unbounded scans. A success resets priority scanning. */
function updateCursor(workerId: string, nextCursor: Candidate | null | undefined) {
  if (nextCursor === undefined) return
  cursors.delete(workerId)
  if (!nextCursor) return
  cursors.set(workerId, { after: nextCursor, seenAt: Date.now() })
  if (cursors.size > MAX_CLAIM_CURSORS) {
    const oldest = cursors.keys().next()
    if (!oldest.done) cursors.delete(oldest.value)
  }
}

export async function claim(worker: WorkerIdentity): Promise<MediaClaim | null> {
  await recoverExpired()
  const turn = await workerTransaction(async tx => {
    const search = await claimSearch(tx, worker)
    return search ? await claimPage(tx, search) : { result: null }
  })
  updateCursor(worker.id, turn.nextCursor)
  return turn.result
}
