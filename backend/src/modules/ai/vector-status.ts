import type { AiOwnerProfile, AiVectorPolicy } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { type CurrentSource, loadSources, progress } from './vector-source.js'
import { derivePoints } from './vector/points.js'
import type { Point, Space, VectorConfig } from './vector/types.js'

const empty = () => ({ indexed: 0, pending: 0, failed: 0, cleanupPending: 0, points: 0, lastSyncAt: null as Date | null })

export function summarizeVectorProgress(rows: Awaited<ReturnType<typeof progress>>) {
  const stats = empty()
  for (const { state, results, points, lastSyncAt } of rows) {
    if (state === 'indexed') stats.indexed += Number(results)
    else if (state === 'failed') stats.failed += Number(results)
    else if (state === 'cleanup') stats.cleanupPending += Number(results)
    else stats.pending += Number(results)
    stats.points += Number(points ?? 0)
    if (lastSyncAt && (!stats.lastSyncAt || lastSyncAt > stats.lastSyncAt)) stats.lastSyncAt = lastSyncAt
  }
  return stats
}

async function scopeHealth(store: VectorConfig['store'], { space, ownerId, point, expectedPoints }: {
  space: Space; ownerId: string; point?: Point; expectedPoints: number
}) {
  const health = await store.inspect(space).catch(() => null)
  if (health?.state !== 'ready') return { state: health?.state ?? 'offline', observedPoints: null, sampleVerified: null }
  try {
    const observedPoints = await store.count({ space, ownerId })
    const sampleVerified = point ? await store.contains({ space, point }) : null
    const ready = observedPoints === expectedPoints && (expectedPoints === 0 || sampleVerified === true)
    return { state: ready ? 'ready' : 'recovering', observedPoints, sampleVerified }
  } catch {
    return { state: 'offline', observedPoints: null, sampleVerified: null }
  }
}

type Stats = ReturnType<typeof summarizeVectorProgress>
type Owner = Pick<AiOwnerProfile, 'disposition' | 'retainIndex'>
type Policy = Pick<AiVectorPolicy, 'face' | 'image'>
type ScopeStatus = {
  space?: Space; owner?: Owner; source?: CurrentSource;
  ownerId: string; stats: Stats; policy: Policy; healthy: boolean
}

function noCoverage(state: string) {
  return { state, observedPoints: null, sampleVerified: null }
}

function uncheckedState(stats: Stats, owner?: Owner) {
  if (stats.cleanupPending > 0) return 'cleanup_pending'
  return owner?.retainIndex === false ? 'released' : 'not_configured'
}

function checkedState(state: string, { stats, owner }: { stats: Stats; owner: Owner }) {
  if (state !== 'ready') return state
  if (stats.pending > 0) return 'pending'
  if (stats.failed > 0) return 'failed'
  return owner.disposition === 'archived' ? 'retained' : state
}

function samplePoint(space: Space, source?: CurrentSource) {
  if (source?.indexCollection !== space.collection) return undefined
  try {
    return derivePoints(space, source).at(0)
  } catch {
    return undefined
  }
}

async function profileHealth(store: VectorConfig['store'], scope: ScopeStatus) {
  const { space, owner, source, ownerId, stats, policy, healthy } = scope
  if (!space) return noCoverage('unknown_config')
  const permitted = space.task === 'face.analysis' ? policy.face : policy.image
  if (owner?.retainIndex !== true || owner.disposition === 'erasing' || !permitted) {
    return noCoverage(uncheckedState(stats, owner))
  }
  if (!healthy) return noCoverage('offline')
  const point = samplePoint(space, source)
  const health = await scopeHealth(store, { space, ownerId, point, expectedPoints: stats.points })
  return { ...health, state: checkedState(health.state, { stats, owner }) }
}

export async function vectorStatus(config: VectorConfig, userId: string) {
  const [storedPolicy, owners, rows, healthy] = await Promise.all([
    prisma.aiVectorPolicy.findUnique({ where: { userId }, select: { image: true, face: true } }),
    prisma.aiOwnerProfile.findMany({ where: { userId, profile: { retiredAt: null } }, select: { profileId: true, disposition: true, retainIndex: true } }),
    progress(userId),
    config.store.healthy().catch(() => false),
  ])
  const policy = storedPolicy ?? { image: false, face: false }
  const sampleIds = rows.flatMap(row => row.sampleId === null ? [] : [row.sampleId])
  const samples = new Map((await loadSources(userId, sampleIds)).map(source => [source.profileId, source]))
  const ownerByProfile = new Map(owners.map(owner => [owner.profileId, owner]))
  const spaces = new Map(config.spaces.map(space => [space.profileId, space]))
  const profileIds = [...new Set([...ownerByProfile.keys(), ...rows.map(row => row.profileId)])].sort()
  const profiles = []
  for (const profileId of profileIds) {
    const owner = ownerByProfile.get(profileId)
    const stats = summarizeVectorProgress(rows.filter(row => row.profileId === profileId))
    const health = await profileHealth(config.store, {
      space: spaces.get(profileId), owner, source: samples.get(profileId), ownerId: userId, stats, policy, healthy,
    })
    profiles.push({ profileId, disposition: owner?.disposition ?? null, retainIndex: owner?.retainIndex ?? false, ...stats, ...health })
  }
  return { healthy, ...summarizeVectorProgress(rows), policy, profiles }
}
