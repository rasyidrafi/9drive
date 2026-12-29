import { Prisma } from '@prisma/client'
import { allowsExecutor } from '../workers/executor-mode.js'
import { online } from '../workers/runtime.js'
import { WORKER_ONLINE_MS } from './admin-workers.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import { clusterIdentity, fromObservations, observationClusterOn, observationScope } from './people/read-scope.js'
import type { ownerProfileStatus } from './profile-management.js'
import type { OwnerProfileKey } from './profile-management-token.js'
import { isBuiltinAiWorker, parseRouting, permitsWorker, resolveRouting, routeForTask } from './routing.js'
import { permits } from './tasks.js'
import { progress } from './vector-source.js'
import { summarizeVectorProgress } from './vector-status.js'

type Tx = Prisma.TransactionClient
type Status = Awaited<ReturnType<typeof ownerProfileStatus>>
type Input = { key: OwnerProfileKey; status: Status; peopleConfigured: boolean }

function profileJobs(tx: Tx, key: OwnerProfileKey) {
  return tx.aiJob.groupBy({
    by: ['status'], where: { ...key, status: { in: ['queued', 'leased', 'failed'] } }, _count: { _all: true },
  })
}

function jobTotals(rows: Awaited<ReturnType<typeof profileJobs>>) {
  const counts = new Map(rows.map(row => [row.status, row._count._all]))
  return { queued: counts.get('queued') ?? 0, leased: counts.get('leased') ?? 0, failed: counts.get('failed') ?? 0 }
}

async function liveResults(tx: Tx, { userId, profileId }: OwnerProfileKey) {
  const rows = await tx.$queryRaw<{ activeFiles: bigint; activeResults: bigint }[]>`
    SELECT COUNT(DISTINCT r.file_id) AS activeFiles, COUNT(*) AS activeResults
    FROM ai_results r JOIN files f ON f.id = r.file_id AND f.user_id = r.user_id
    WHERE r.user_id = ${userId} AND r.profile_id = ${profileId} AND ${eligibleResultSql()}`
  return { activeFiles: Number(rows[0].activeFiles), activeResults: Number(rows[0].activeResults) }
}

function blockedReason(status: Status, counts: { registered: number; available: number; routable: number }) {
  if (status.disposition === 'erasing') return 'profile_erasing'
  if (status.disposition === 'archived') return 'profile_archived'
  if (!status.approved) return 'profile_retired'
  if (counts.registered === 0) return 'no_registered_worker'
  if (counts.available === 0) return 'no_available_worker'
  return counts.routable === 0 ? 'routing_blocked' : null
}

function availableForRouting(worker: { status: string; maxConcurrency: number; sessionExpiresAt: Date | null; lastSeenAt: Date | null }, now: Date) {
  return worker.status === 'active' && worker.maxConcurrency > 0 && worker.sessionExpiresAt !== null &&
    worker.sessionExpiresAt > now && (worker.lastSeenAt === null || online(worker, WORKER_ONLINE_MS))
}

async function workerDiagnostics(tx: Tx, { key, status }: Pick<Input, 'key' | 'status'>) {
  const { userId } = key
  const [workers, policy] = await Promise.all([
    tx.registeredWorker.findMany({
      where: { userId, status: { in: ['active', 'paused'] }, compressionGrants: { equals: Prisma.DbNull }, processingGrants: { equals: Prisma.DbNull } },
      select: { id: true, status: true, grants: true, managedKey: true, lastSeenAt: true, sessionExpiresAt: true, maxConcurrency: true },
    }),
    tx.workerPolicy.findUnique({ where: { userId }, select: { routing: true } }),
  ])
  const registered = workers.filter(worker => permits(worker, status))
  const now = new Date()
  const available = registered.filter(worker => availableForRouting(worker, now))
  const rule = routeForTask(resolveRouting(parseRouting(policy?.routing)), status.task)
  const routable = status.approved && status.disposition === 'available' ? available.filter(worker => {
    const builtin = isBuiltinAiWorker(worker)
    return allowsExecutor(builtin) && permitsWorker(rule, { id: worker.id, builtin })
  }).length : 0
  const onlineCount = registered.filter(worker => online(worker, WORKER_ONLINE_MS)).length
  return { registered: registered.length, online: onlineCount, routable,
    blockedReason: blockedReason(status, { registered: registered.length, available: available.length, routable }) }
}

async function observationTotals(tx: Tx, key: OwnerProfileKey) {
  const rows = await tx.$queryRaw<{ faces: bigint; identities: bigint }[]>`
    SELECT COUNT(*) AS faces, COUNT(DISTINCT i.id) AS identities
    ${fromObservations}
    LEFT JOIN ai_clusters c ON ${observationClusterOn}
    ${clusterIdentity}
    JOIN ai_people_states ps ON ps.user_id = a.user_id AND ps.enabled = TRUE
    JOIN ai_vector_policies vp ON vp.user_id = a.user_id AND vp.face = TRUE
    WHERE ${observationScope(key)}`
  return { faces: Number(rows[0].faces), identities: Number(rows[0].identities) }
}

async function peopleDiagnostics(tx: Tx, { key, status, peopleConfigured }: Input) {
  const empty = { faces: 0, identities: 0, peopleEnabled: false }
  if (!peopleConfigured || status.task !== 'face.analysis' || status.disposition === 'erasing') return empty
  const scope = await tx.aiPeopleScope.findFirst({
    where: { ...key, owner: { enabled: true, user: { aiVectorPolicy: { face: true } } } }, select: { enabled: true },
  })
  if (scope === null) return empty
  const peopleEnabled = scope.enabled && status.approved && status.disposition === 'available' && status.retainIndex && status.peoplePolicy !== null
  return { ...await observationTotals(tx, key), peopleEnabled }
}

export async function profileDiagnostics(tx: Tx, input: Input) {
  const { key } = input
  const [workers, jobs, media, index, people] = await Promise.all([
    workerDiagnostics(tx, input), profileJobs(tx, key), liveResults(tx, key),
    progress(key.userId, { profileId: key.profileId, db: tx }), peopleDiagnostics(tx, input),
  ])
  const { pending, failed, cleanupPending } = summarizeVectorProgress(index)
  return { ...workers, ...jobTotals(jobs), ...media, pendingIndex: pending, failedIndex: failed, cleanup: cleanupPending, ...people }
}
