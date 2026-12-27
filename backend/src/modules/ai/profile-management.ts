import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { allProfiles, getProfile, historicalProfile } from './profiles.js'
import type { OwnerProfileKey } from './profile-management-token.js'
import { eligible, matchesEntry } from './vector-source.js'

type Tx = Prisma.TransactionClient
const activeJobStatuses = ['queued', 'leased']
const initialScope = { disposition: 'available', scopeEpoch: 0, retainIndex: true } as const

export function profileNotFound() {
  return new HttpError(HTTP.NOT_FOUND, 'AI_PROFILE_NOT_FOUND', 'AI profile not found.')
}

export function activeJobs(key: OwnerProfileKey) {
  return { ...key, status: { in: activeJobStatuses } }
}

export function readableClusters(filter: { userId: string; profileId?: string }): Prisma.AiClusterWhereInput {
  return { ...filter, scope: { owner: { enabled: true, user: { aiVectorPolicy: { face: true } } } } }
}

function byProfile(rows: { profileId: string | null; _count: { _all: number } }[]) {
  return new Map(rows.map(row => [row.profileId, row._count._all]))
}

// WHY: A checkpoint without a published source is an outstanding cleanup, not coverage.
function indexedProfiles(tx: Tx, filter: { userId: string; profileId?: string }) {
  const { userId, profileId } = filter
  return tx.$queryRaw<{ profileId: string; total: bigint }[]>`
    SELECT e.profile_id AS profileId, COUNT(*) AS total
    FROM ai_vector_entries e WHERE e.user_id = ${userId} AND e.state = 'indexed'
      ${profileId === undefined ? Prisma.empty : Prisma.sql`AND e.profile_id = ${profileId}`}
      AND EXISTS (SELECT 1 ${eligible} AND ${matchesEntry} AND r.completed_at = e.source_updated_at)
    GROUP BY e.profile_id`
}

async function scopeMetrics(tx: Tx, filter: { userId: string; profileId?: string }) {
  const [scopes, results, queued, indexed, clusters] = await Promise.all([
    tx.aiOwnerProfile.findMany({ where: filter, select: { profileId: true, disposition: true, scopeEpoch: true, retainIndex: true } }),
    tx.aiResult.groupBy({ by: ['profileId'], where: { ...filter, profileId: filter.profileId ?? { not: null } }, _count: { _all: true } }),
    tx.aiJob.groupBy({ by: ['profileId'], where: { ...filter, status: { in: activeJobStatuses } }, _count: { _all: true } }),
    indexedProfiles(tx, filter),
    tx.aiCluster.groupBy({ by: ['profileId'], where: readableClusters(filter), _count: { _all: true } }),
  ])
  return {
    scopes: new Map(scopes.map(({ profileId, ...state }) => [profileId, state])),
    results: byProfile(results), queued: byProfile(queued), clusters: byProfile(clusters),
    indexed: new Map(indexed.map(row => [row.profileId, Number(row.total)])),
  }
}

type ScopeMetrics = Awaited<ReturnType<typeof scopeMetrics>>
type Profile = NonNullable<ReturnType<typeof historicalProfile>>

function visible(profile: Profile, data: ScopeMetrics) {
  return !!getProfile(profile.id) || data.scopes.has(profile.id) || data.results.has(profile.id) || data.queued.has(profile.id)
}

function project(profile: Profile, data: ScopeMetrics) {
  const { id, task, modelId, modelRevision, label, dimension, peoplePolicy, video } = profile
  return {
    id, task, modelId, modelRevision, label, dimension, peoplePolicy, video,
    approved: !!getProfile(id), ...(data.scopes.get(id) ?? initialScope),
    results: data.results.get(id) ?? 0, queued: data.queued.get(id) ?? 0,
    indexed: data.indexed.get(id) ?? 0, clusters: data.clusters.get(id) ?? 0,
  }
}

export async function listOwnerProfiles(userId: string) {
  const data = await scopeMetrics(prisma, { userId })
  return { profiles: allProfiles().filter(profile => visible(profile, data)).map(profile => project(profile, data)) }
}

export async function ownerProfileStatus(key: OwnerProfileKey) {
  const profile = getProfile(key.profileId) ?? historicalProfile(key.profileId)
  if (!profile) throw profileNotFound()
  const data = await scopeMetrics(prisma, key)
  if (!visible(profile, data)) throw profileNotFound()
  return project(profile, data)
}
