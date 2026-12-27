import { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { workerTransaction } from '../workers/runtime.js'
import { clearScopeHistory } from './people/operations.js'
import { getProfile, historicalProfile } from './profiles.js'
import { activeJobs, ownerProfileStatus, profileNotFound, readableClusters } from './profile-management.js'
import { finishErases } from './profile-erase-finalize.js'
import { eraseSnapshot, issueEraseToken, type OwnerProfileKey, readEraseToken } from './profile-management-token.js'

type Tx = Prisma.TransactionClient
type StoredScope = { disposition: 'available' | 'archived' | 'erasing'; scopeEpoch: number; retainIndex: boolean }
type ScopeUpdate = StoredScope & { disposition: 'available' | 'archived' }
const initialScope: StoredScope = { disposition: 'available', scopeEpoch: 0, retainIndex: true }

function conflict(code: string, message: string) {
  return new HttpError(HTTP.CONFLICT, code, message)
}

function staleScope() {
  return conflict('AI_PROFILE_CHANGED', 'This profile has changed. Refresh and try again.')
}

async function lockActiveAdmin(tx: Tx, userId: string) {
  const owners = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${userId} AND role = 'admin' AND status = 'active' FOR UPDATE`
  if (owners.length === 0) throw new HttpError(HTTP.FORBIDDEN, 'ADMIN_REQUIRED', 'Administrator access required.')
}

async function lockOwnerScope(tx: Tx, key: OwnerProfileKey) {
  const { userId, profileId } = key
  const approved = getProfile(profileId) !== undefined
  if (!approved && historicalProfile(profileId) === undefined) throw profileNotFound()
  await lockActiveAdmin(tx, userId)
  // WHY: Serialize with policy/reconciler and People writer before touching dependent rows.
  const policies = await tx.$queryRaw<{ policyVersion: number }[]>`
    SELECT policy_version AS policyVersion FROM ai_automation_policies WHERE user_id = ${userId} FOR UPDATE`
  const people = await tx.$queryRaw<{ revision: number }[]>`
    SELECT revision FROM ai_people_states WHERE user_id = ${userId} FOR UPDATE`
  const scopes = await tx.$queryRaw<{
    scopeEpoch: number; retainIndex: boolean | number; disposition: StoredScope['disposition']
  }[]>`SELECT disposition, scope_epoch AS scopeEpoch, retain_index AS retainIndex
    FROM ai_owner_profiles WHERE user_id = ${userId} AND profile_id = ${profileId} FOR UPDATE`
  const stored = scopes.at(0)
  if (stored === undefined && !approved) throw profileNotFound()
  const scope = stored === undefined ? initialScope : { ...stored, retainIndex: Boolean(stored.retainIndex) }
  return { epoch: scope.scopeEpoch, scope, approved, policyVersion: policies.at(0)?.policyVersion ?? 0, revision: people.at(0)?.revision ?? 0 }
}

async function ensureNotDefault(tx: Tx, key: OwnerProfileKey) {
  if (await tx.aiAutomationGrant.findFirst({ where: { ...key, effectiveUntil: null }, select: { id: true } })) {
    throw conflict('AI_PROFILE_IS_DEFAULT', 'Change or stop upload automation for this profile first.')
  }
}

async function suppressHistoricalUploads(tx: Tx, key: OwnerProfileKey) {
  await tx.aiAutomationGrant.deleteMany({ where: { ...key, effectiveUntil: { not: null } } })
}

async function setScope(tx: Tx, { key, update }: { key: OwnerProfileKey; update: StoredScope }) {
  const { disposition, scopeEpoch, retainIndex } = update
  if (scopeEpoch === 0) await tx.aiOwnerProfile.createMany({ data: [key], skipDuplicates: true })
  const changed = await tx.aiOwnerProfile.updateMany({
    where: { ...key, scopeEpoch }, data: { disposition, retainIndex, scopeEpoch: { increment: 1 } },
  })
  if (changed.count !== 1) throw staleScope()
}

function requireStableScope(state: Awaited<ReturnType<typeof lockOwnerScope>>, epoch: number) {
  if (state.epoch !== epoch || state.scope.disposition === 'erasing') throw staleScope()
}

async function ensureMayArchive(tx: Tx, key: OwnerProfileKey) {
  await ensureNotDefault(tx, key)
  if (await tx.aiJob.count({ where: activeJobs(key) })) {
    throw conflict('AI_PROFILE_HAS_BACKLOG', 'Finish or cancel queued and running jobs before archiving this profile.')
  }
  // WHY: Re-enabling a profile is not consent to schedule uploads from previous windows.
  await suppressHistoricalUploads(tx, key)
}

export async function updateOwnerProfile(key: OwnerProfileKey, update: ScopeUpdate) {
  await workerTransaction(async tx => {
    const state = await lockOwnerScope(tx, key)
    requireStableScope(state, update.scopeEpoch)
    const previous = state.scope.disposition
    if (previous === update.disposition && state.scope.retainIndex === update.retainIndex) return
    if (update.disposition === 'available' && previous !== 'available' && !state.approved) {
      throw conflict('AI_PROFILE_NOT_APPROVED', 'This profile is no longer approved for new work.')
    }
    if (update.disposition === 'archived') await ensureMayArchive(tx, key)
    await setScope(tx, { key, update })
  })
  return await ownerProfileStatus(key)
}

// WHY: Lease renewals and progress do not constitute new work; ignore them for confirmation.
function backlogSnapshot(tx: Tx, { userId, profileId }: OwnerProfileKey) {
  return tx.$queryRaw<{ status: 'queued' | 'leased'; total: bigint; workDigest: string }[]>`
    SELECT status, COUNT(*) AS total, HEX(BIT_XOR(UNHEX(SHA2(CONCAT_WS(':', id, attempt,
      available_at, COALESCE(worker_id, ''), COALESCE(lease_hash, ''), COALESCE(scope_epoch, -1)), 256)))) AS workDigest
    FROM ai_jobs WHERE user_id = ${userId} AND profile_id = ${profileId} AND status IN ('queued', 'leased')
    GROUP BY status ORDER BY status
  `
}

async function eraseImpact(tx: Tx, { key, state }: { key: OwnerProfileKey; state: Awaited<ReturnType<typeof lockOwnerScope>> }) {
  const results = await tx.aiResult.count({ where: key })
  const clusters = await tx.aiCluster.count({ where: key })
  const latest = await tx.aiResult.findFirst({ where: key, select: { id: true }, orderBy: [{ completedAt: 'desc' }, { id: 'desc' }] })
  const backlog = (await backlogSnapshot(tx, key)).map(({ total, ...row }) => ({ ...row, total: Number(total) }))
  const snapshot = eraseSnapshot(key, [state.policyVersion, state.revision, results, clusters, latest?.id, backlog])
  return {
    results, snapshot,
    queued: backlog.find(row => row.status === 'queued')?.total ?? 0,
    leased: backlog.find(row => row.status === 'leased')?.total ?? 0,
  }
}

export function previewProfileErase(key: OwnerProfileKey) {
  return workerTransaction(async tx => {
    const state = await lockOwnerScope(tx, key)
    requireStableScope(state, state.epoch)
    await ensureNotDefault(tx, key)
    const { snapshot, ...counts } = await eraseImpact(tx, { key, state })
    const clusters = await tx.aiCluster.count({ where: readableClusters(key) })
    return { ...counts, clusters, token: issueEraseToken(key, { scopeEpoch: state.epoch, snapshot }) }
  })
}

async function erasePeople(tx: Tx, { userId, profileId }: OwnerProfileKey) {
  await tx.$executeRaw`
    UPDATE people_identities i JOIN ai_people_faces f ON f.user_id = i.user_id AND f.id = i.cover_id
    SET i.cover_id = NULL WHERE f.user_id = ${userId} AND f.profile_id = ${profileId}`
  await clearScopeHistory(tx, { userId, profileId })
  // WHY: Remove membership before clusters; the face-to-cluster FK deliberately does not cascade.
  await tx.aiPeopleSource.deleteMany({ where: { userId, profileId } })
  await tx.aiPeopleScope.deleteMany({ where: { userId, profileId } })
  await tx.aiPeopleState.updateMany({ where: { userId }, data: { revision: { increment: 1 } } })
}

async function purgeProfile(tx: Tx, key: OwnerProfileKey) {
  const { userId, profileId } = key
  await tx.aiJob.updateMany({
    where: key,
    data: {
      status: 'deleted', errorCode: 'AI_PROFILE_ERASED', automaticRevoked: true, videoFaceConsent: false,
      workerId: null, leaseExpiresAt: null, leaseHash: null, frameDigests: Prisma.DbNull,
      sourceVersion: null, baseResultId: null, baseRevision: null, completedAt: null, scopeEpoch: null,
      progressPercent: null, etaAt: null, executionModelId: null, executionModelRevision: null,
    },
  })
  if ((getProfile(profileId) ?? historicalProfile(profileId))?.task === 'face.analysis') {
    await tx.$executeRaw`
      DELETE p FROM ai_canonical_previews p JOIN ai_jobs j ON j.user_id = p.user_id AND j.file_id = p.file_id
      WHERE j.user_id = ${userId} AND j.profile_id = ${profileId}`
    await erasePeople(tx, key)
  }
  // WHY: Never delete vector checkpoints here, even for an in-flight or failed index write.
  await tx.aiResult.deleteMany({ where: key })
}

export async function eraseOwnerProfile(key: OwnerProfileKey, token: string) {
  const confirmation = readEraseToken(key, token)
  await workerTransaction(async tx => {
    const state = await lockOwnerScope(tx, key)
    if (await alreadyErased(tx, { key, state, confirmedEpoch: confirmation.scopeEpoch })) return
    requireStableScope(state, confirmation.scopeEpoch)
    await ensureNotDefault(tx, key)
    if ((await eraseImpact(tx, { key, state })).snapshot !== confirmation.snapshot) throw staleScope()
    await setScope(tx, { key, update: { scopeEpoch: state.epoch, disposition: 'erasing', retainIndex: false } })
    await suppressHistoricalUploads(tx, key)
    await purgeProfile(tx, key)
    await finishErases(tx, key)
  })
  return await ownerProfileStatus(key)
}

async function alreadyErased(tx: Tx, options: {
  key: OwnerProfileKey; state: Awaited<ReturnType<typeof lockOwnerScope>>; confirmedEpoch: number
}) {
  const { key, state, confirmedEpoch } = options
  if (state.epoch !== confirmedEpoch + 1 || state.scope.retainIndex) return false
  if (state.scope.disposition === 'erasing') return true
  if (state.scope.disposition !== 'archived') return false
  // WHY: Accept a duplicate confirmation without letting it authorize another purge.
  return (await tx.aiResult.count({ where: key })) === 0 && (await tx.aiCluster.count({ where: key })) === 0 &&
    (await tx.aiJob.count({ where: { ...key, status: { not: 'deleted' } } })) === 0
}
