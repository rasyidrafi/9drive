import type { z } from 'zod'
import { access, inventory, locked, missing, writer, type Tx } from '../people-repository.js'
import { indexingStatus } from '../people-source-work.js'
import type { listWorkers } from '../admin-workers.js'
import { matchingSpace, type PeopleConfig } from './config.js'
import { undoPlan } from './identity-edits.js'
import type { scopeAction } from './identity-contract.js'
import { clearScopeHistory, historyStatus } from './operations.js'
import { mergeQuestions } from './questions.js'
import { views } from './views.js'

type Config = { userId: string; config: PeopleConfig }
type Selection = z.infer<typeof scopeAction>
type Workers = Awaited<ReturnType<typeof listWorkers>>

const freshWork = { workKey: null, cursor: null, failed: false }

async function eligibleProfiles(tx: Tx, { userId, config }: Config) {
  const scopes = await tx.aiOwnerProfile.findMany({ where: { userId, disposition: 'available', retainIndex: true }, select: { profileId: true } })
  return scopes.map(row => row.profileId).filter(profileId => matchingSpace(config, profileId) !== undefined)
}

export async function setPeopleEnabled(tx: Tx, { userId, config, revision, enabled }: Config & { revision: number; enabled: boolean }) {
  const owner = await writer(tx, { userId, revision })
  if (enabled && !owner.indexing) throw locked()
  if (enabled) {
    const profileIds = await eligibleProfiles(tx, { userId, config })
    if (profileIds.length) await tx.aiPeopleScope.createMany({ data: profileIds.map(profileId => ({ userId, profileId, enabled })), skipDuplicates: true })
  }
  await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 }, enabled } })
}

async function resetPeople(tx: Tx, { userId, selection }: { userId: string; selection: Selection }) {
  const profileId = selection.scope === 'profile' ? selection.profileId : undefined
  const where = { userId, profileId }
  await tx.aiPeopleScope.updateMany({ where, data: { ...freshWork, enabled: false, lastSyncAt: null } })
  if (profileId !== undefined) {
    await tx.$executeRaw`UPDATE people_identities i JOIN ai_people_faces a ON a.user_id=i.user_id AND a.id=i.cover_id
      SET i.cover_id=NULL WHERE i.user_id=${userId} AND a.profile_id=${profileId}`
    await clearScopeHistory(tx, { userId, profileId })
  } else await tx.aiPeopleOperation.deleteMany({ where: { userId } })
  await tx.aiPeopleSource.deleteMany({ where })
  await tx.aiCluster.deleteMany({ where })
  if (profileId === undefined) {
    await tx.peopleIdentity.deleteMany({ where: { userId } })
    await tx.aiPeopleScope.deleteMany({ where: { userId } })
  } else {
    // WHY: Remember the reset before a newly eligible profile can be provisioned.
    await tx.aiPeopleScope.createMany({ data: [{ userId, profileId }], skipDuplicates: true })
  }
}

async function retryPeople(tx: Tx, { userId, config, selection }: Config & { selection: Selection }) {
  const eligible = await eligibleProfiles(tx, { userId, config })
  const ids = selection.scope === 'all' ? eligible : eligible.filter(id => id === selection.profileId)
  if (selection.scope === 'profile' && !ids.length) throw locked()
  if (!ids.length) return
  await tx.aiPeopleScope.createMany({ data: ids.map(profileId => ({ userId, profileId, enabled: true })), skipDuplicates: true })
  await tx.aiPeopleScope.updateMany({ where: { userId, profileId: { in: ids } }, data: { ...freshWork, enabled: true } })
}

export async function changePeopleScope(tx: Tx, { userId, config, selection, kind }: Config & { selection: Selection; kind: 'reset' | 'retry' }) {
  const owner = await writer(tx, { userId, revision: selection.revision })
  if (selection.scope === 'profile') {
    const profile = await tx.aiOwnerProfile.findFirst({ where: { userId, profileId: selection.profileId,
      disposition: { not: 'erasing' }, profile: { task: 'face.analysis', retiredAt: null } }, select: { profileId: true } })
    if (!profile) throw missing()
  }
  if (kind === 'reset') await resetPeople(tx, { userId, selection })
  else {
    if (!owner.enabled || !owner.indexing) throw locked()
    await retryPeople(tx, { userId, config, selection })
  }
  await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 },
    ...(kind === 'reset' && selection.scope === 'all' && { enabled: false }) } })
}

function workerFor(workers: Workers, profile: { modelId: string; modelRevision: string }) {
  return workers.some(worker => worker.online && worker.grants.some(grant => grant.task === 'face.analysis' &&
    grant.modelId === profile.modelId && grant.modelRevision === profile.modelRevision))
}

async function profileStatus(tx: Tx, { userId, config, profileId, enabled }: Config & { profileId: string; enabled: boolean }) {
  const scope = { userId, profileId }
  const data = await inventory(tx, { ...scope, config })
  const { people, review } = views(data)
  const merge = await mergeQuestions(tx, { ...scope, data, people })
  const space = enabled ? matchingSpace(config, profileId) : undefined
  const queued = space ? await tx.aiPeopleWork.count({ where: scope }) : 0
  const index = space ? await indexingStatus(tx, { ...scope, space }) : { pendingIndex: 0, failed: 0 }
  return { pending: space ? queued + data.need.length : 0, pendingIndex: index.pendingIndex,
    failed: index.failed, processed: data.active.size, review: review + merge.length, mergeQuestions: merge }
}

const emptyProgress = { pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0,
  mergeQuestions: [] as Awaited<ReturnType<typeof mergeQuestions>> }

async function scopedStatuses(tx: Tx, { userId, config, canRead, workers }: Config & { canRead: boolean; workers: Workers }) {
  const profiles = await tx.aiOwnerProfile.findMany({ where: { userId, disposition: { not: 'erasing' }, profile: { task: 'face.analysis', retiredAt: null } },
    orderBy: { profileId: 'asc' }, include: { peopleScope: true, profile: { select: { modelId: true, modelRevision: true } } } })
  const scopes = []
  for (const { profileId, peopleScope, profile, disposition, retainIndex } of profiles) {
    const { enabled, lastSyncAt, failed } = peopleScope ?? { enabled: false, lastSyncAt: null, failed: false }
    const ready = canRead && disposition === 'available' && retainIndex && enabled
    const progress = canRead ? await profileStatus(tx, { userId, profileId, config, enabled: ready }) : emptyProgress
    scopes.push({ ...progress, profileId, disposition, enabled,
      workerAvailable: workerFor(workers, profile), lastSyncAt,
      failed: progress.failed + Number(ready && failed) })
  }
  return scopes
}

export async function peopleStatus(tx: Tx, { userId, config, healthy, workers }: Config & { healthy: boolean; workers: Workers }) {
  const { enabled, indexing, revision } = await access(tx, userId)
  const canRead = enabled && indexing
  const scopes = await scopedStatuses(tx, { userId, config, canRead, workers })
  const summary = scopes.reduce((all, item) => ({ pending: all.pending + item.pending, pendingIndex: all.pendingIndex + item.pendingIndex,
    failed: all.failed + item.failed, processed: all.processed + item.processed, review: all.review + item.review,
    mergeQuestions: [...all.mergeQuestions, ...item.mergeQuestions] }), emptyProgress)
  const history = canRead ? await historyStatus(tx, { userId, validate: entry => undoPlan(tx, { userId, config, entry }) })
    : { history: [], undoConflict: null, canUndo: false }
  const lastSyncAt = scopes.flatMap(scope => scope.lastSyncAt === null ? [] : [scope.lastSyncAt])
    .sort((left, right) => right.getTime() - left.getTime()).at(0) ?? null
  return { enabled, indexing, revision, healthy, scopes, ...summary, ...history, lastSyncAt,
    workerAvailable: scopes.some(scope => scope.workerAvailable) }
}
