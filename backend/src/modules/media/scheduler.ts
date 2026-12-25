import { sourceVersion } from './version.js'
import { builtinSlots, profileVersion } from './profile.js'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { Prisma, type File, type MediaJob, type MediaPolicy } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { retryDelay, workerTransaction } from '../workers/runtime.js'
import { assertWorker, builtinStatus } from './auth.js'
import { taskFor } from './queue.js'
import { isMediaTask, leaseDigest, mediaGrants, mediaTasks, routingModes, type MediaClaim, type MediaTask, type WorkerIdentity } from './types.js'

type Tx = Prisma.TransactionClient
type JobWithFile = MediaJob & { file: File }
type Candidate = { id: string; fileId: string; userId: string; task: MediaTask; mimeType: string; route: string; sourceVersion: string; priority: number; createdAt: Date; availableAt: Date }
type Id = { id: string }

const MAX_ATTEMPTS = 3
const RECOVERY_BATCH = 32
const PAGE_SIZE = 64
const FRESH_MS = 45_000
const GRACE_MS = 5_000
const SATURATION_MS = 30_000
const AGE_STEP_SECONDS = 30

// The built-in is not an AI worker. A runtime row serializes its global
// capacity and cooldown across API processes without inventing a user.
const BUILTIN_LOCK = 'builtin'

function stale() { return new HttpError(409, 'LEASE_STALE', 'Lease is no longer valid.') }
function denied() { return new HttpError(401, 'MEDIA_AUTH_INVALID', 'Media worker authentication failed.') }
function isBuiltin(worker: WorkerIdentity) { return worker.id === 'builtin' && worker.userId === null }
function addMs(date: Date, ms: number) { return new Date(date.getTime() + ms) }
function leaseMs(task: MediaTask) { return task === 'image.thumbnail' ? 60_000 : 180_000 }

async function databaseTime(tx: Tx): Promise<Date> {
  const [row] = await tx.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  return row.ts
}

async function policyLock(tx: Tx, userId: string): Promise<MediaPolicy> {
  // The upsert also locks an absent policy: a concurrent admin change cannot
  // slip between observing the default and granting a lease.
  await tx.$executeRaw`
    INSERT INTO media_policies (userId) VALUES (${userId})
    ON DUPLICATE KEY UPDATE userId = VALUES(userId)
  `
  return tx.mediaPolicy.findUniqueOrThrow({ where: { userId } })
}

async function builtinLock(tx: Tx) {
  await tx.$executeRaw`
    INSERT INTO media_runtime (id, failures) VALUES (${BUILTIN_LOCK}, 0)
    ON DUPLICATE KEY UPDATE id = VALUES(id)
  `
  return tx.mediaRuntime.findUniqueOrThrow({ where: { id: BUILTIN_LOCK } })
}

async function lockWorker(tx: Tx, worker: WorkerIdentity): Promise<void> {
  if (isBuiltin(worker)) {
    await builtinLock(tx)
    return
  }
  if (!worker.userId || worker.id === 'builtin') throw denied()
  const [row] = await tx.$queryRaw<Id[]>`SELECT id FROM workers WHERE id = ${worker.id} FOR UPDATE`
  if (!row) throw denied()
  // Pin the owner's status and role as well as the worker's grants/status.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${worker.userId} FOR SHARE`
}

function cooldownState(until: Date | null, failures: number, at: Date) {
  // A long healthy/idle interval ends the consecutive failure streak.
  const previous = until && at.getTime() - until.getTime() < 5 * 60_000 ? failures : 0
  const count = Math.min(100, previous + 1)
  return { failures: count, until: addMs(at, retryDelay(count)) }
}

async function coolWorker(tx: Tx, workerId: string | null, at: Date) {
  if (!workerId) return
  if (workerId === 'builtin') {
    // lockWorker already holds this row, including during lease recovery.
    const previous = await tx.mediaRuntime.findUniqueOrThrow({ where: { id: BUILTIN_LOCK } })
    const next = cooldownState(previous.cooldownUntil, previous.failures, at)
    if (!previous.cooldownUntil || next.until > previous.cooldownUntil) {
      await tx.mediaRuntime.update({ where: { id: BUILTIN_LOCK }, data: { cooldownUntil: next.until, failures: next.failures } })
    }
    return
  }
  const worker = await tx.registeredWorker.findUnique({ where: { id: workerId }, select: { mediaCooldownUntil: true, mediaFailures: true } })
  if (!worker) return
  const next = cooldownState(worker.mediaCooldownUntil, worker.mediaFailures, at)
  // Old expirations discovered later must never shorten an existing cooldown.
  if (!worker.mediaCooldownUntil || next.until > worker.mediaCooldownUntil) {
    await tx.registeredWorker.update({ where: { id: workerId }, data: { mediaCooldownUntil: next.until, mediaFailures: next.failures } })
  }
}

function retryData(job: MediaJob, at: Date, code: string) {
  const retry = job.attempt < MAX_ATTEMPTS
  return {
    status: retry ? 'queued' : 'failed', availableAt: retry ? addMs(at, retryDelay(job.attempt)) : at,
    workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: code,
  }
}

let recoveryCursor: { id: string; leaseExpiresAt: Date } | null = null

async function recoverExpired() {
  const [{ ts: now }] = await prisma.$queryRaw<{ ts: Date }[]>`SELECT UTC_TIMESTAMP(3) AS ts`
  const page = (after: typeof recoveryCursor) => prisma.mediaJob.findMany({
    where: { status: 'leased', leaseExpiresAt: { lte: now }, ...(after ? { OR: [
      { leaseExpiresAt: { gt: after.leaseExpiresAt } }, { leaseExpiresAt: after.leaseExpiresAt, id: { gt: after.id } },
    ] } : {}) },
    select: { id: true, workerId: true, leaseExpiresAt: true }, orderBy: [{ leaseExpiresAt: 'asc' }, { id: 'asc' }], take: RECOVERY_BATCH,
  })
  let expired = await page(recoveryCursor)
  if (!expired.length && recoveryCursor) expired = await page(null)
  const last = expired[expired.length - 1]
  recoveryCursor = expired.length === RECOVERY_BATCH && last?.leaseExpiresAt
    ? { id: last.id, leaseExpiresAt: last.leaseExpiresAt } : null
  for (const candidate of expired) {
    await workerTransaction(async tx => {
      // Always worker before job, as in claim and lease actions. SKIP LOCKED
      // avoids waiting on an input/result operation still holding either row.
      if (candidate.workerId === 'builtin') {
        const [locked] = await tx.$queryRaw<Id[]>`SELECT id FROM media_runtime WHERE id = ${BUILTIN_LOCK} FOR UPDATE SKIP LOCKED`
        if (!locked) {
          if (await tx.mediaRuntime.findUnique({ where: { id: BUILTIN_LOCK } })) return
          await builtinLock(tx)
        }
      } else if (candidate.workerId) {
        const [locked] = await tx.$queryRaw<Id[]>`SELECT id FROM workers WHERE id = ${candidate.workerId} FOR UPDATE SKIP LOCKED`
        if (!locked && await tx.registeredWorker.findUnique({ where: { id: candidate.workerId }, select: { id: true } })) return
      }
      const [locked] = await tx.$queryRaw<Id[]>`SELECT id FROM media_jobs WHERE id = ${candidate.id} FOR UPDATE SKIP LOCKED`
      if (!locked) return
      const job = await tx.mediaJob.findUnique({ where: { id: candidate.id } })
      const time = await databaseTime(tx)
      if (!job || job.workerId !== candidate.workerId || job.status !== 'leased' || !job.leaseExpiresAt || job.leaseExpiresAt > time) return
      await tx.mediaJob.update({ where: { id: job.id }, data: retryData(job, job.leaseExpiresAt, 'LEASE_EXPIRED') })
      await coolWorker(tx, job.workerId, job.leaseExpiresAt)
    })
  }
}

function formats(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item === item.toLowerCase() && taskFor(item) !== null)
    : []
}

function supports(available: string[], mime: string): boolean {
  return available.includes(mime.toLowerCase())
}

function formatCondition(available: string[]): Prisma.Sql {
  return available.length ? Prisma.sql`LOWER(f.mime_type) IN (${Prisma.join(available)})` : Prisma.sql`FALSE`
}

function routing(policy: MediaPolicy, task: MediaTask): { enabled: boolean; route: string } {
  return task === 'image.thumbnail'
    ? { enabled: policy.imageEnabled, route: policy.imageRouting }
    : { enabled: policy.videoEnabled, route: policy.videoRouting }
}

function permitted(route: string, builtin: boolean): boolean {
  return routingModes.some(mode => mode === route) && (builtin ? route !== 'external-only' : route !== 'built-in-only')
}

type ExternalPreference = { userId: string; task: MediaTask; mimeType: string; eligibleSince: Date; freeSince: Date | null }
type PreferenceContext = {
  externals: Map<string, ExternalPreference>
  builtin: ReturnType<typeof builtinStatus>
  builtinCooldown: Date | null
  builtinUsed: number
  usedByTask: Map<string, number>
}
type Preference = { delay: number; since: number }

function preferenceKey(candidate: Pick<Candidate, 'userId' | 'task' | 'mimeType'>) {
  return JSON.stringify([candidate.userId, candidate.task, candidate.mimeType.toLowerCase()])
}

// Aggregate per distinct owner/task/MIME, not per job or returned worker.
// This keeps round trips and result size bounded by PAGE_SIZE even for owners
// with many workers. Re-read after locking the candidate before leasing it.
async function preferenceContext(tx: Tx, worker: WorkerIdentity, page: Pick<Candidate, 'userId' | 'task' | 'mimeType' | 'route'>[], now: Date): Promise<PreferenceContext> {
  const profiles = new Map(page.filter(c => c.route === 'prefer-external').map(c => [preferenceKey(c), c]))
  const wanted = [...profiles.values()].map(c => Prisma.sql`SELECT ${c.userId} AS userId, ${c.task} AS task, ${c.mimeType.toLowerCase()} AS mimeType`)
  const since = Prisma.sql`GREATEST(COALESCE(w.mediaOnlineSince, w.mediaHeartbeatAt),
    COALESCE(w.mediaCooldownUntil, w.mediaOnlineSince, w.mediaHeartbeatAt))`
  const externals = isBuiltin(worker) && wanted.length ? await tx.$queryRaw<ExternalPreference[]>(Prisma.sql`
    SELECT wanted.userId, wanted.task, wanted.mimeType, MIN(${since}) AS eligibleSince,
      MIN(CASE WHEN (SELECT COUNT(*) FROM media_jobs active
        WHERE active.workerId = w.id AND active.status = 'leased' AND active.leaseExpiresAt > ${now})
        < LEAST(w.mediaCapacity, w.max_concurrency) THEN ${since} ELSE NULL END) AS freeSince
    FROM (${Prisma.join(wanted, ' UNION ALL ')}) AS wanted
    JOIN workers w ON w.user_id = wanted.userId
    JOIN users u ON u.id = w.user_id AND u.status = 'active' AND u.role = 'admin'
    WHERE w.status = 'active' AND w.managed_key IS NULL AND w.credential_hash IS NOT NULL
      AND w.mediaHeartbeatAt > ${addMs(now, -FRESH_MS)}
      AND (w.mediaCooldownUntil IS NULL OR w.mediaCooldownUntil <= ${now})
      AND LEAST(w.mediaCapacity, w.max_concurrency) > 0
      AND JSON_TYPE(w.grants) = 'ARRAY' AND JSON_LENGTH(w.grants) > 0
      AND JSON_CONTAINS(w.grants, JSON_OBJECT('task', wanted.task))
      AND NOT EXISTS (SELECT 1 FROM JSON_TABLE(w.grants, '$[*]' COLUMNS
        (task VARCHAR(48) PATH '$.task' NULL ON EMPTY NULL ON ERROR)) AS grant_entry
        WHERE grant_entry.task IS NULL OR (BINARY grant_entry.task <> BINARY 'image.thumbnail'
          AND BINARY grant_entry.task <> BINARY 'video.thumbnail'))
      AND JSON_TYPE(w.mediaFormats) = 'ARRAY'
      AND JSON_CONTAINS(w.mediaFormats, JSON_QUOTE(wanted.mimeType))
    GROUP BY wanted.userId, wanted.task, wanted.mimeType
  `) : []
  const checkBuiltin = !isBuiltin(worker) && page.some(c => c.route === 'prefer-built-in')
  const runtime = checkBuiltin ? await tx.mediaRuntime.findUnique({ where: { id: BUILTIN_LOCK } }) : null
  const slots = checkBuiltin ? await tx.mediaJob.groupBy({ by: ['task'],
    where: { workerId: 'builtin', status: 'leased', leaseExpiresAt: { gt: now } }, _count: { _all: true } }) : []
  const builtinUsed = slots.reduce((sum, row) => sum + row._count._all, 0)
  const usedByTask = new Map(slots.map(row => [row.task, row._count._all]))
  return { externals: new Map(externals.map(row => [preferenceKey(row), row])), builtin: builtinStatus(),
    builtinCooldown: runtime?.cooldownUntil ?? null, builtinUsed, usedByTask }
}

function preference(worker: WorkerIdentity, candidate: Pick<Candidate, 'userId' | 'task' | 'mimeType'>, route: string, state: PreferenceContext, now: Date): Preference {
  if (isBuiltin(worker) && route === 'prefer-external') {
    const eligible = state.externals.get(preferenceKey(candidate))
    if (!eligible) return { delay: 0, since: 0 }
    // Start a fresh grace period when a compatible preferred worker returns,
    // even if this job has already been queued for hours. Heartbeats do not
    // reset onlineSince, so preference has a finite saturation bound.
    return { delay: eligible.freeSince ? GRACE_MS : SATURATION_MS,
      since: (eligible.freeSince ?? eligible.eligibleSince).getTime() }
  }
  if (!isBuiltin(worker) && route === 'prefer-built-in') {
    const builtin = state.builtin
    if (!builtin.online || builtin.capacity <= 0 || !supports(formats(builtin.formats), candidate.mimeType) ||
        (state.builtinCooldown && state.builtinCooldown > now)) return { delay: 0, since: 0 }
    const free = state.builtinUsed < builtin.capacity && (state.usedByTask.get(candidate.task) ?? 0) < builtinSlots[candidate.task]
    return { delay: free ? GRACE_MS : SATURATION_MS,
      since: Math.max(builtin.onlineSince ? new Date(builtin.onlineSince).getTime() : now.getTime(), state.builtinCooldown?.getTime() ?? 0) }
  }
  return { delay: 0, since: 0 }
}

function ready(availableAt: Date, pref: Preference, now: Date) {
  return Math.max(availableAt.getTime(), pref.since) + pref.delay <= now.getTime()
}

async function nextCandidates(tx: Tx, worker: WorkerIdentity, tasks: MediaTask[], available: string[], now: Date, after?: Candidate): Promise<Candidate[]> {
  const age = Prisma.sql`(j.priority + FLOOR(GREATEST(TIMESTAMPDIFF(SECOND, j.createdAt, ${now}), 0) / ${AGE_STEP_SECONDS}))`
  const afterScore = after ? after.priority + Math.floor(Math.max(now.getTime() - after.createdAt.getTime(), 0) / (AGE_STEP_SECONDS * 1000)) : 0
  const cursor = after ? Prisma.sql`AND (${age} < ${afterScore} OR (${age} = ${afterScore} AND
    (j.createdAt > ${after.createdAt} OR (j.createdAt = ${after.createdAt} AND j.id > ${after.id}))))` : Prisma.empty
  const routes = isBuiltin(worker)
    ? ['prefer-external', 'prefer-built-in', 'built-in-only', 'any']
    : ['prefer-external', 'prefer-built-in', 'external-only', 'any']
  return tx.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT j.id, j.fileId, j.userId, j.task, j.sourceVersion, f.mime_type AS mimeType,
      CASE WHEN j.task = 'image.thumbnail' THEN COALESCE(p.imageRouting, 'prefer-external')
        ELSE COALESCE(p.videoRouting, 'prefer-external') END AS route,
      j.priority, j.createdAt, j.availableAt
    FROM media_jobs j
    JOIN files f ON f.id = j.fileId AND f.user_id = j.userId
    LEFT JOIN media_policies p ON p.userId = j.userId
    WHERE j.status = 'queued' AND j.attempt < ${MAX_ATTEMPTS} AND j.availableAt <= ${now}
      AND j.profileVersion = ${profileVersion} AND j.task IN (${Prisma.join(tasks)})
      ${isBuiltin(worker) ? Prisma.empty : Prisma.sql`AND j.userId = ${worker.userId}`}
      AND f.status = 'active' AND f.deleted_at IS NULL AND ${formatCondition(available)}
      AND ((j.task = 'image.thumbnail' AND COALESCE(p.imageEnabled, TRUE) = TRUE
            AND COALESCE(p.imageRouting, 'prefer-external') IN (${Prisma.join(routes)}))
        OR (j.task = 'video.thumbnail' AND COALESCE(p.videoEnabled, TRUE) = TRUE
            AND COALESCE(p.videoRouting, 'prefer-external') IN (${Prisma.join(routes)})))
      ${cursor}
    ORDER BY ${age} DESC, j.createdAt ASC, j.id ASC LIMIT ${PAGE_SIZE}
  `)
}

// Advancing past a page that is entirely blocked lets lower-priority runnable
// jobs make progress without scanning the whole queue in one poll. A success
// resets the cursor so newly visible high-priority work is considered first.
const cursors = new Map<string, { after: Candidate; seenAt: number }>()
const CURSOR_TTL = 2 * 60_000

export async function claim(worker: WorkerIdentity): Promise<MediaClaim | null> {
  await recoverExpired()
  let nextCursor: Candidate | null | undefined
  const result = await workerTransaction(async tx => {
    nextCursor = undefined
    await lockWorker(tx, worker)
    const now = await databaseTime(tx)
    let tasks: MediaTask[]
    let available: string[]
    let capacity: number
    if (isBuiltin(worker)) {
      const state = builtinStatus()
      const runtime = await tx.mediaRuntime.findUniqueOrThrow({ where: { id: BUILTIN_LOCK } })
      if (!state.online || (runtime.cooldownUntil && runtime.cooldownUntil > now)) return null
      tasks = [...mediaTasks]
      available = formats(state.formats)
      capacity = state.capacity
    } else {
      const row = await tx.registeredWorker.findUnique({ where: { id: worker.id }, select: {
        grants: true, mediaHeartbeatAt: true, mediaCooldownUntil: true, mediaFormats: true, mediaCapacity: true, maxConcurrency: true,
      } })
      tasks = row ? mediaGrants(row.grants) : []
      if (!row || !tasks.length) throw denied()
      await assertWorker(tx, worker, tasks[0])
      if (!row.mediaHeartbeatAt || row.mediaHeartbeatAt <= addMs(now, -FRESH_MS) ||
          (row.mediaCooldownUntil && row.mediaCooldownUntil > now)) return null
      available = formats(row.mediaFormats)
      capacity = Math.min(row.mediaCapacity, row.maxConcurrency)
    }
    if (capacity <= 0 || !available.length) return null
    const active = await tx.mediaJob.groupBy({ by: ['task'],
      where: { workerId: worker.id, status: 'leased', leaseExpiresAt: { gt: now } }, _count: { _all: true } })
    if (active.reduce((count, row) => count + row._count._all, 0) >= capacity) return null
    if (isBuiltin(worker)) {
      tasks = tasks.filter(task => (active.find(row => row.task === task)?._count._all ?? 0) < builtinSlots[task])
      if (!tasks.length) return null
    }

    const saved = cursors.get(worker.id)
    const after = saved && Date.now() - saved.seenAt < CURSOR_TTL ? saved.after : undefined
    let page = await nextCandidates(tx, worker, tasks, available, now, after)
    if (!page.length && after) page = await nextCandidates(tx, worker, tasks, available, now)
    if (!page.length) { nextCursor = null; return null }
    const context = await preferenceContext(tx, worker, page, now)
    const sources = await tx.file.findMany({ where: { id: { in: page.map(candidate => candidate.fileId) } } })
    const byId = new Map(sources.map(file => [file.id, file]))
    for (const candidate of page) {
      if (!ready(candidate.availableAt, preference(worker, candidate, candidate.route, context, now), now)) continue
      const source = byId.get(candidate.fileId)
      // Stale generations can become current again after a replacement is
      // reverted. Skip them rather than leaving a permanent cancellation.
      if (!source || source.userId !== candidate.userId || source.status !== 'active' || source.deletedAt ||
          taskFor(source.mimeType) !== candidate.task || sourceVersion(source) !== candidate.sourceVersion) continue

      // File before job, matching deletion/cascade and lease actions. Read
      // candidates without locks so a blocked preference never monopolizes
      // the job that its preferred worker should be allowed to claim.
      const [file] = await tx.$queryRaw<Id[]>`
        SELECT id FROM files WHERE id = ${candidate.fileId} AND user_id = ${candidate.userId} FOR SHARE SKIP LOCKED
      `
      if (!file) continue
      const [locked] = await tx.$queryRaw<Id[]>`SELECT id FROM media_jobs WHERE id = ${candidate.id} FOR UPDATE SKIP LOCKED`
      if (!locked) return null
      const job = await tx.mediaJob.findUnique({ where: { id: candidate.id }, include: { file: true } })
      const policy = await policyLock(tx, candidate.userId)
      const time = await databaseTime(tx)
      if (!job || job.fileId !== candidate.fileId || job.userId !== candidate.userId ||
          job.status !== 'queued' || job.attempt >= MAX_ATTEMPTS || job.availableAt > time ||
          job.profileVersion !== profileVersion || !isMediaTask(job.task) || !tasks.includes(job.task)) return null
      const current = routing(policy, job.task)
      if (!current.enabled || !permitted(current.route, isBuiltin(worker)) ||
          !supports(available, job.file.mimeType)) return null
      if (job.file.userId !== job.userId || job.file.status !== 'active' || job.file.deletedAt ||
          taskFor(job.file.mimeType) !== job.task || sourceVersion(job.file) !== job.sourceVersion) return null
      const currentCandidate = { userId: job.userId, task: job.task, mimeType: job.file.mimeType }
      const currentContext = await preferenceContext(tx, worker, [{ ...currentCandidate, route: current.route }], time)
      if (!ready(job.availableAt, preference(worker, currentCandidate, current.route, currentContext, time), time)) return null
      await assertWorker(tx, worker, job.task)
      const lease = randomBytes(32).toString('base64url')
      const expiresAt = addMs(await databaseTime(tx), leaseMs(job.task))
      await tx.mediaJob.update({ where: { id: job.id }, data: {
        status: 'leased', attempt: { increment: 1 }, workerId: worker.id,
        leaseHash: leaseDigest(lease), leaseExpiresAt: expiresAt, errorCode: null,
      } })
      nextCursor = null
      return { id: job.id, task: job.task, lease, expiresAt: expiresAt.toISOString(), mimeType: job.file.mimeType,
        sizeBytes: job.file.sizeBytes.toString(), profileVersion: job.profileVersion }
    }
    nextCursor = page.length === PAGE_SIZE ? page[page.length - 1] : null
    return null
  })
  if (nextCursor === null) cursors.delete(worker.id)
  else if (nextCursor) {
    cursors.delete(worker.id)
    cursors.set(worker.id, { after: nextCursor, seenAt: Date.now() })
    if (cursors.size > 1024) cursors.delete(cursors.keys().next().value!)
  }
  return result
}

export async function checkLease(tx: Tx, worker: WorkerIdentity, id: string, lease: string): Promise<JobWithFile> {
  if (!lease || lease.length > 512) throw stale()
  await lockWorker(tx, worker)
  const before = await tx.mediaJob.findUnique({ where: { id }, select: { fileId: true, userId: true } })
  if (!before || (!isBuiltin(worker) && before.userId !== worker.userId)) throw stale()
  const [file] = await tx.$queryRaw<Id[]>`
    SELECT id FROM files WHERE id = ${before.fileId} AND user_id = ${before.userId} FOR SHARE
  `
  if (!file) throw stale()
  await tx.$queryRaw`SELECT id FROM media_jobs WHERE id = ${id} FOR UPDATE`
  const job = await tx.mediaJob.findUnique({ where: { id }, include: { file: true } })
  const now = await databaseTime(tx)
  const hash = leaseDigest(lease)
  if (!job || !isMediaTask(job.task) || job.status !== 'leased' || job.workerId !== worker.id ||
      job.userId !== before.userId || job.fileId !== before.fileId || !job.leaseHash ||
      job.leaseHash.length !== hash.length || !timingSafeEqual(Buffer.from(job.leaseHash), Buffer.from(hash)) ||
      !job.leaseExpiresAt || job.leaseExpiresAt <= now || job.profileVersion !== profileVersion ||
      job.file.userId !== job.userId || job.file.status !== 'active' || job.file.deletedAt ||
      taskFor(job.file.mimeType) !== job.task || sourceVersion(job.file) !== job.sourceVersion) throw stale()
  await assertWorker(tx, worker, job.task)
  return job
}

export async function renew(worker: WorkerIdentity, id: string, lease: string): Promise<Date> {
  return workerTransaction(async tx => {
    const job = await checkLease(tx, worker, id, lease)
    const now = await databaseTime(tx)
    if (!job.leaseExpiresAt || job.leaseExpiresAt <= now || !isMediaTask(job.task)) throw stale()
    const expiresAt = addMs(now, leaseMs(job.task))
    await tx.mediaJob.update({ where: { id }, data: { leaseExpiresAt: expiresAt } })
    return expiresAt
  })
}

export async function fail(worker: WorkerIdentity, id: string, lease: string, code: string): Promise<void> {
  if (!/^[A-Z][A-Z0-9_]{0,47}$/.test(code)) throw new HttpError(400, 'VALIDATION_ERROR', 'Invalid failure code.')
  await workerTransaction(async tx => {
    const job = await checkLease(tx, worker, id, lease)
    const now = await databaseTime(tx)
    if (!job.leaseExpiresAt || job.leaseExpiresAt <= now) throw stale()
    await tx.mediaJob.update({ where: { id }, data: retryData(job, now, code) })
    await coolWorker(tx, worker.id, now)
  })
}

// Called by publication in the same transaction as checkLease and completion.
export async function resetFailures(tx: Tx, worker: WorkerIdentity): Promise<void> {
  await lockWorker(tx, worker)
  if (isBuiltin(worker)) {
    await tx.mediaRuntime.update({ where: { id: BUILTIN_LOCK }, data: { cooldownUntil: null, failures: 0 } })
  } else {
    await tx.registeredWorker.update({ where: { id: worker.id }, data: { mediaCooldownUntil: null, mediaFailures: 0 } })
  }
}
