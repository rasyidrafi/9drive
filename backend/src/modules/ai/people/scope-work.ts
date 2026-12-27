import type { Tx } from '../people-repository.js'
import { writer } from '../people-repository.js'

export type ScopeKey = { userId: string; profileId: string }
export type ScopeEpoch = ScopeKey & { scopeEpoch: number }
export type WorkSnapshot = ScopeEpoch & { revision: number }

export function scopeWhere({ userId, profileId }: ScopeKey) {
  return { userId_profileId: { userId, profileId } }
}

export async function lockWorkScope(tx: Tx, snapshot: WorkSnapshot & { createMissing?: boolean }) {
  const { userId, profileId, revision, scopeEpoch } = snapshot
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id=${userId} AND role='admin' AND status='active' FOR SHARE`
  if (!owners.length) return
  const owner = await writer(tx, { userId, revision })
  if (!owner.enabled || !owner.indexing) return
  const profiles = await tx.$queryRaw<{ scopeEpoch: number }[]>`
    SELECT scope_epoch AS scopeEpoch FROM ai_owner_profiles
    WHERE user_id=${userId} AND profile_id=${profileId}
      AND disposition='available' AND retain_index=TRUE FOR SHARE`
  if (profiles[0]?.scopeEpoch !== scopeEpoch) return
  const scope = await tx.aiPeopleScope.findUnique({ where: scopeWhere(snapshot) })
  if (!scope && snapshot.createMissing) return await tx.aiPeopleScope.create({ data: { userId, profileId, enabled: true } })
  return scope?.enabled ? scope : undefined
}
