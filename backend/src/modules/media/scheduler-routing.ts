import { Prisma, type MediaPolicy } from '@prisma/client'
import { profileVersion } from './profile.js'
import { taskFor } from './queue.js'
import type { MediaTask, WorkerIdentity } from './types.js'

export type Candidate = { id: string; fileId: string; userId: string; task: MediaTask; mimeType: string; route: string; sourceVersion: string; priority: number; createdAt: Date; availableAt: Date }

export const MAX_ATTEMPTS = 3
export const PAGE_SIZE = 64
export const FRESH_MS = 45_000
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

export function permitted(route: string, id: string): boolean {
  return id !== 'builtin' && id !== '00000000-0000-4000-8000-000000000002' &&
    (route === 'external-only' || route === `worker:${id}`)
}

function formatCondition(available: string[]): Prisma.Sql {
  return available.length ? Prisma.sql`LOWER(f.mime_type) IN (${Prisma.join(available)})` : Prisma.sql`FALSE`
}

type CandidateSearch = { worker: WorkerIdentity; tasks: MediaTask[]; available: string[]; now: Date; after?: Candidate }

export async function nextCandidates(tx: Prisma.TransactionClient, { worker, tasks, available, now, after }: CandidateSearch): Promise<Candidate[]> {
  if (worker.userId === null || worker.userId === '' || !permitted('external-only', worker.id)) return []
  const age = Prisma.sql`(j.priority + FLOOR(GREATEST(TIMESTAMPDIFF(SECOND, j.createdAt, ${now}), 0) / ${AGE_STEP_SECONDS}))`
  const afterScore = after ? after.priority + Math.floor(Math.max(now.getTime() - after.createdAt.getTime(), 0) / AGE_STEP_MS) : 0
  const cursor = after ? Prisma.sql`AND (${age} < ${afterScore} OR (${age} = ${afterScore} AND
    (j.createdAt > ${after.createdAt} OR (j.createdAt = ${after.createdAt} AND j.id > ${after.id}))))` : Prisma.empty
  const routes = ['external-only', `worker:${worker.id}`]
  return await tx.$queryRaw<Candidate[]>(Prisma.sql`
    SELECT j.id, j.fileId, j.userId, j.task, j.sourceVersion, f.mime_type AS mimeType,
      CASE WHEN j.task = 'image.thumbnail' THEN COALESCE(p.imageRouting, 'external-only')
        ELSE COALESCE(p.videoRouting, 'external-only') END AS route,
      j.priority, j.createdAt, j.availableAt
    FROM media_jobs j
    JOIN files f ON f.id = j.fileId AND f.user_id = j.userId
    LEFT JOIN media_policies p ON p.userId = j.userId
    WHERE j.status = 'queued' AND j.attempt < ${MAX_ATTEMPTS} AND j.availableAt <= ${now}
      AND j.profileVersion = ${profileVersion} AND j.task IN (${Prisma.join(tasks)})
      AND j.userId = ${worker.userId}
      AND f.provider = 's3' AND f.status = 'active' AND f.deleted_at IS NULL AND f.pending_sha256 IS NULL AND ${formatCondition(available)}
      AND ((j.task = 'image.thumbnail' AND COALESCE(p.imageEnabled, TRUE) = TRUE
            AND COALESCE(p.imageRouting, 'external-only') IN (${Prisma.join(routes)}))
        OR (j.task = 'video.thumbnail' AND COALESCE(p.videoEnabled, TRUE) = TRUE
            AND COALESCE(p.videoRouting, 'external-only') IN (${Prisma.join(routes)})))
      ${cursor}
    ORDER BY ${age} DESC, j.createdAt ASC, j.id ASC LIMIT ${PAGE_SIZE}
  `)
}
