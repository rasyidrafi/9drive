import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { finishErases } from './profile-erase-finalize.js'
import { eligible, matchesEntry, retained } from './vector-source.js'
import type { IndexAddress } from './vector/types.js'

type Intent = IndexAddress & { completedAt: Date; scopeEpoch: number }

function ownsLease(token: string) {
  return Prisma.sql`EXISTS (SELECT 1 FROM ai_vector_leases WHERE id = 1 AND token = ${token} AND expires_at > UTC_TIMESTAMP(3))`
}

export async function beginIndex(intent: Intent, token: string) {
  const { resultId, ownerId, profileId, collection, completedAt, scopeEpoch } = intent
  return (await prisma.$executeRaw`
    INSERT INTO ai_vector_entries (result_id, user_id, profile_id, collection, source_updated_at, state, points, synced_at)
    SELECT r.id, r.user_id, r.profile_id, ${collection}, r.completed_at, 'pending', 0, UTC_TIMESTAMP(3)
    ${eligible} AND r.id = ${resultId} AND r.user_id = ${ownerId} AND r.profile_id = ${profileId}
      AND r.completed_at = ${completedAt} AND op.scope_epoch = ${scopeEpoch} AND ${ownsLease(token)}
    ON DUPLICATE KEY UPDATE state = IF(collection = ${collection}, 'pending', state),
      synced_at = IF(collection = ${collection}, UTC_TIMESTAMP(3), synced_at),
      source_updated_at = IF(collection = ${collection}, ${completedAt}, source_updated_at)
  `) > 0
}

export function finishIndex({ intent, state, points }: { intent: Intent; state: 'indexed' | 'failed'; points: number }, token: string) {
  return prisma.$executeRaw`
    UPDATE ai_vector_entries e SET e.state = ${state}, e.points = ${points}, e.synced_at = UTC_TIMESTAMP(3)
    WHERE e.result_id = ${intent.resultId} AND e.user_id = ${intent.ownerId} AND e.profile_id = ${intent.profileId}
      AND e.collection = ${intent.collection} AND e.source_updated_at = ${intent.completedAt} AND e.state = 'pending'
      AND ${ownsLease(token)} AND EXISTS (SELECT 1 ${eligible} AND ${matchesEntry}
        AND r.completed_at = e.source_updated_at AND op.scope_epoch = ${intent.scopeEpoch})`
}

export function preserveIntent(intent: Intent) {
  const { resultId, ownerId, profileId, collection, completedAt } = intent
  return prisma.$executeRaw`
    INSERT IGNORE INTO ai_vector_entries (result_id, user_id, profile_id, collection, source_updated_at, state, points)
    VALUES (${resultId}, ${ownerId}, ${profileId}, ${collection}, ${completedAt}, 'pending', 0)`
}

function scopedEntry(address: IndexAddress) {
  return Prisma.sql`e.result_id = ${address.resultId} AND e.user_id = ${address.ownerId}
    AND e.profile_id = ${address.profileId} AND e.collection = ${address.collection}`
}

export async function beginCleanup(address: IndexAddress, token: string) {
  return (await prisma.$executeRaw`
    UPDATE ai_vector_entries e SET e.state = 'cleanup', e.synced_at = UTC_TIMESTAMP(3)
    WHERE ${scopedEntry(address)} AND ${ownsLease(token)}
      AND NOT EXISTS (SELECT 1 ${retained} AND ${matchesEntry})`) > 0
}

export function finishCleanup(address: IndexAddress, token: string) {
  return prisma.$transaction(async tx => {
    const removed = await tx.$executeRaw`
      DELETE e FROM ai_vector_entries e WHERE ${scopedEntry(address)} AND ${ownsLease(token)}
        AND NOT EXISTS (SELECT 1 ${retained} AND ${matchesEntry})`
    if (removed === 1) await finishErases(tx, { userId: address.ownerId, profileId: address.profileId })
    return removed
  })
}

export function retryEntry(address: IndexAddress) {
  return prisma.$executeRaw`
    UPDATE ai_vector_entries e SET e.state = 'pending', e.synced_at = NULL
    WHERE ${scopedEntry(address)}`
}
