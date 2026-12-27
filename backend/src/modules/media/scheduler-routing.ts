import { Prisma, type MediaPolicy } from '@prisma/client'
import { allowsExecutor } from '../workers/executor-mode.js'
import { builtinStatus } from './auth.js'
import { builtinSlots, profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import { routingModes, type MediaTask, type WorkerIdentity } from './types.js'

export type Candidate = { id: string; fileId: string; userId: string; task: MediaTask; mimeType: string; route: string; sourceVersion: string; priority: number; createdAt: Date; availableAt: Date }
type CandidateProfile = Pick<Candidate, 'userId' | 'task' | 'mimeType' | 'route'>
type ExternalPreference = Omit<CandidateProfile, 'route'> & { eligibleSince: Date; freeSince: Date | null }
type PreferenceContext = {
  externals: Map<string, ExternalPreference>
  builtin: ReturnType<typeof builtinStatus>
  builtinCooldown: Date | null
  builtinUsed: number
  usedByTask: Map<string, number>
}
type Preference = { delay: number; since: number }

export const MAX_ATTEMPTS = 3
export const PAGE_SIZE = 64
export const FRESH_MS = 45_000
const GRACE_MS = 5_000
const SATURATION_MS = 30_000
const AGE_STEP_SECONDS = 30
const MS_PER_SECOND = 1_000
const AGE_STEP_MS = AGE_STEP_SECONDS * MS_PER_SECOND

export function formats(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item === item.toLowerCase() && taskFor(item) !== null)
    : []
}

export function supports(available: string[], mime: string): boolean {
  return available.includes(mime.toLowerCase())
}

export function hasCooldown(until: Date | null, now: Date): boolean {
  return until !== null && until > now
}

export function routing(policy: MediaPolicy, task: MediaTask): { enabled: boolean; route: string } {
  return task === 'image.thumbnail'
    ? { enabled: policy.imageEnabled, route: policy.imageRouting }
    : { enabled: policy.videoEnabled, route: policy.videoRouting }
}

export function permitted(route: string, { builtin, id }: { builtin: boolean; id: string }): boolean {
  if (!allowsExecutor(builtin)) return false
  if (route.startsWith('worker:')) return !builtin && route === `worker:${id}`
  return routingModes.some(mode => mode === route) && (builtin ? route !== 'external-only' : route !== 'built-in-only')
}

function preferenceKey(candidate: Omit<CandidateProfile, 'route'>) {
  return JSON.stringify([candidate.userId, candidate.task, candidate.mimeType.toLowerCase()])
}

/* WHY: Aggregate distinct owner/task/MIME profiles to keep round trips and result size bounded by the page, not the worker population. */
async function externalPreferences(tx: Prisma.TransactionClient, { page, now }: { page: CandidateProfile[]; now: Date }) {
  const profiles = new Map(page.filter(candidate => candidate.route === 'prefer-external').map(candidate => [preferenceKey(candidate), candidate]))
  const wanted = [...profiles.values()].map(candidate => Prisma.sql`SELECT ${candidate.userId} AS userId, ${candidate.task} AS task, ${candidate.mimeType.toLowerCase()} AS mimeType`)
  if (wanted.length === 0) return []
  const since = Prisma.sql`GREATEST(COALESCE(w.mediaOnlineSince, w.mediaHeartbeatAt),
    COALESCE(w.mediaCooldownUntil, w.mediaOnlineSince, w.mediaHeartbeatAt))`
  return await tx.$queryRaw<ExternalPreference[]>(Prisma.sql`
    SELECT wanted.userId, wanted.task, wanted.mimeType, MIN(${since}) AS eligibleSince,
      MIN(CASE WHEN (SELECT COUNT(*) FROM media_jobs active
        WHERE active.workerId = w.id AND active.status = 'leased' AND active.leaseExpiresAt > ${now})
        < LEAST(w.mediaCapacity, w.max_concurrency) THEN ${since} ELSE NULL END) AS freeSince
    FROM (${Prisma.join(wanted, ' UNION ALL ')}) AS wanted
    JOIN workers w ON w.user_id = wanted.userId
    JOIN users u ON u.id = w.user_id AND u.status = 'active'
    WHERE w.status = 'active' AND w.managed_key IS NULL AND w.credential_hash IS NOT NULL
      AND w.mediaHeartbeatAt > ${new Date(now.getTime() - FRESH_MS)}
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
  `)
}

export async function preferenceContext(tx: Prisma.TransactionClient, { builtin, page, now }: { builtin: boolean; page: CandidateProfile[]; now: Date }): Promise<PreferenceContext> {
  const externals = builtin && allowsExecutor(false) ? await externalPreferences(tx, { page, now }) : []
  const checkBuiltin = !builtin && page.some(candidate => candidate.route === 'prefer-built-in')
  const runtime = checkBuiltin ? await tx.mediaRuntime.findUnique({ where: { id: 'builtin' } }) : null
  const slots = checkBuiltin ? await tx.mediaJob.groupBy({ by: ['task'],
    where: { workerId: 'builtin', status: 'leased', leaseExpiresAt: { gt: now } }, _count: { _all: true } }) : []
  const builtinUsed = slots.reduce((sum, row) => sum + row._count._all, 0)
  const usedByTask = new Map(slots.map(row => [row.task, row._count._all]))
  return { externals: new Map(externals.map(row => [preferenceKey(row), row])), builtin: builtinStatus(),
    builtinCooldown: runtime?.cooldownUntil ?? null, builtinUsed, usedByTask }
}

const NO_PREFERENCE: Preference = { delay: 0, since: 0 }

export function builtinTaskSlots(task: MediaTask): number {
  return task === 'image.thumbnail' ? builtinSlots['image.thumbnail'] : builtinSlots['video.thumbnail']
}

function builtinPreference(candidate: CandidateProfile, { state, now }: { state: PreferenceContext; now: Date }): Preference {
  const builtin = state.builtin
  if (!canPreferBuiltin(candidate, { state, now })) return NO_PREFERENCE
  const free = state.builtinUsed < builtin.capacity && (state.usedByTask.get(candidate.task) ?? 0) < builtinTaskSlots(candidate.task)
  return { delay: free ? GRACE_MS : SATURATION_MS,
    since: Math.max(builtin.onlineSince === null ? now.getTime() : Date.parse(builtin.onlineSince), state.builtinCooldown?.getTime() ?? 0) }
}

function canPreferBuiltin(candidate: CandidateProfile, { state, now }: { state: PreferenceContext; now: Date }): boolean {
  const builtin = state.builtin
  return Boolean(builtin.online) && builtinTaskSlots(candidate.task) > 0 && !(builtin.capacity <= 0) && supports(formats(builtin.formats), candidate.mimeType) &&
    !hasCooldown(state.builtinCooldown, now)
}

function preference(candidate: CandidateProfile, { builtin, state, now }: { builtin: boolean; state: PreferenceContext; now: Date }): Preference {
  if (builtin && candidate.route === 'prefer-external') {
    const eligible = state.externals.get(preferenceKey(candidate))
    if (!eligible) return NO_PREFERENCE
    /* WHY: A compatible worker's return starts fresh grace even for old jobs, but heartbeats do not reset onlineSince. */
    return { delay: eligible.freeSince ? GRACE_MS : SATURATION_MS,
      since: (eligible.freeSince ?? eligible.eligibleSince).getTime() }
  }
  if (!builtin && candidate.route === 'prefer-built-in') return builtinPreference(candidate, { state, now })
  return NO_PREFERENCE
}

export function isReady(candidate: CandidateProfile & { availableAt: Date }, options: { builtin: boolean; state: PreferenceContext; now: Date }) {
  const pref = preference(candidate, options)
  return Math.max(candidate.availableAt.getTime(), pref.since) + pref.delay <= options.now.getTime()
}

function formatCondition(available: string[]): Prisma.Sql {
  return available.length ? Prisma.sql`LOWER(f.mime_type) IN (${Prisma.join(available)})` : Prisma.sql`FALSE`
}

type CandidateSearch = { worker: WorkerIdentity; builtin: boolean; tasks: MediaTask[]; available: string[]; now: Date; after?: Candidate }

export async function nextCandidates(tx: Prisma.TransactionClient, { worker, builtin, tasks, available, now, after }: CandidateSearch): Promise<Candidate[]> {
  const age = Prisma.sql`(j.priority + FLOOR(GREATEST(TIMESTAMPDIFF(SECOND, j.createdAt, ${now}), 0) / ${AGE_STEP_SECONDS}))`
  const afterScore = after ? after.priority + Math.floor(Math.max(now.getTime() - after.createdAt.getTime(), 0) / AGE_STEP_MS) : 0
  const cursor = after ? Prisma.sql`AND (${age} < ${afterScore} OR (${age} = ${afterScore} AND
    (j.createdAt > ${after.createdAt} OR (j.createdAt = ${after.createdAt} AND j.id > ${after.id}))))` : Prisma.empty
  const routes = builtin
    ? ['prefer-external', 'prefer-built-in', 'built-in-only', 'any']
    : ['prefer-external', 'prefer-built-in', 'external-only', 'any', `worker:${worker.id}`]
  return await tx.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT j.id, j.fileId, j.userId, j.task, j.sourceVersion, f.mime_type AS mimeType,
      CASE WHEN j.task = 'image.thumbnail' THEN COALESCE(p.imageRouting, 'prefer-external')
        ELSE COALESCE(p.videoRouting, 'prefer-external') END AS route,
      j.priority, j.createdAt, j.availableAt
    FROM media_jobs j
    JOIN files f ON f.id = j.fileId AND f.user_id = j.userId
    LEFT JOIN media_policies p ON p.userId = j.userId
    WHERE j.status = 'queued' AND j.attempt < ${MAX_ATTEMPTS} AND j.availableAt <= ${now}
      AND j.profileVersion = ${profileVersion} AND j.task IN (${Prisma.join(tasks)})
      ${builtin ? Prisma.empty : Prisma.sql`AND j.userId = ${worker.userId}`}
      AND f.status = 'active' AND f.deleted_at IS NULL AND ${formatCondition(available)}
      AND ((j.task = 'image.thumbnail' AND COALESCE(p.imageEnabled, TRUE) = TRUE
            AND COALESCE(p.imageRouting, 'prefer-external') IN (${Prisma.join(routes)}))
        OR (j.task = 'video.thumbnail' AND COALESCE(p.videoEnabled, TRUE) = TRUE
            AND COALESCE(p.videoRouting, 'prefer-external') IN (${Prisma.join(routes)})))
      ${cursor}
    ORDER BY ${age} DESC, j.createdAt ASC, j.id ASC LIMIT ${PAGE_SIZE}
  `)
}
