import { evidenceCurrent, runLinkage } from './people-linkage-sync.js'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { conflict, inventory, save, type Tx } from './people-repository.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import { applyMerge, proposeMerge } from './people/auto-merge.js'
import { GroupingDispatchError, externalMergeProposal, type ExternalProposal, type GroupingPairing, samePairing } from './people-remote.js'
import { askAboutNames } from './people/questions.js'
import { matchingSpace, type PeopleConfig } from './people/config.js'
import { match } from './people/match.js'
import { pruneHistory, recordOperation } from './people/operations.js'
import { hasIncompleteIndex, prepare, reconcileAvailability, reconcileAvailabilityPage } from './people-source-work.js'
import { getFace } from './people/match-evidence.js'
import { readFace } from './people/storage-rows.js'
import type { Book, Face } from './people/types.js'
import { batchRetriever } from './people/sync-matching.js'
import { claim, decisionKey, defer, enqueue, followUpRevision, scheduleEdit, targets, type Target } from './people/work.js'
import { gatherAvailable } from './people/grouping-deferral.js'
import { withPeoplePolicy } from './people/policy.js'
import { lockWorkScope, scopeWhere, type ScopeKey, type WorkSnapshot } from './people/scope-work.js'
import type { Space } from './vector/types.js'

const SCOPE_PAGE_SIZE = 16
const GROUPING_TIMEOUT_MS = 30_000
const readCommitted = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }
type Context = WorkSnapshot & { config: PeopleConfig; space: Space }
type Evidence = Awaited<ReturnType<ReturnType<typeof batchRetriever>>>
type Gathered = { target: Target; evidence: Evidence; external: ExternalProposal | null; personId: string | null }
type Decision = Context & Gathered & { nextRevision: number }

function groupingSignal(): AbortSignal {
  return AbortSignal.timeout(GROUPING_TIMEOUT_MS)
}

async function hasConsent(context: Context): Promise<boolean> {
  const { userId, profileId, revision, scopeEpoch } = context
  const rows = await prisma.$queryRaw<{ userId: string }[]>`
    SELECT s.user_id AS userId ${eligibleScopes()}
    AND s.user_id=${userId} AND s.profile_id=${profileId} AND o.revision=${revision} AND p.scope_epoch=${scopeEpoch}`
  return rows.length === 1
}

async function gather(context: Context, batch: Target[]) {
  const resultIds = batch.map(row => row.resultId)
  const { book, indexed } = await inventory(prisma, { ...context, resultIds })
  const retrieve = batchRetriever(context)
  return await gatherAvailable(batch, async (target, proposalUnavailable): Promise<Gathered> => {
    const face = getFace(book.faces, target.id)
    if (!face || face.ignored === true || !indexed.has(face.id)) throw conflict()
    if (proposalUnavailable && face.personId !== null) throw new GroupingDispatchError()
    const evidence = await retrieve(face)
    if (evidence.retry) throw new Error('People evidence temporarily unavailable')
    const external = face.personId === null ? null : await proposeExternal(context, { target, evidence, personId: face.personId })
    return { target, evidence, external, personId: face.personId }
  })
}

async function proposeExternal(context: Context, { evidence, target, personId }: Omit<Gathered, 'external' | 'personId'> & { personId: string }) {
  const current = await inventory(prisma, { ...context, resultIds: evidence.resultIds })
  assertCurrent(current, { target, evidence })
  if (getFace(current.book.faces, target.id)?.personId !== personId) throw conflict()
  const check = async () => await hasConsent(context) &&
    await evidenceCurrent(prisma, { ...context, resultIds: evidence.resultIds, lock: false })
  return await externalMergeProposal({
    userId: context.userId,
    book: current.book,
    input: { target: personId, mergePeers: evidence.mergePeers, vectors: evidence.vectors,
      complete: evidence.complete, active: current.active },
    signal: groupingSignal(),
    check,
  })
}

export async function hasUnavailableMergeReferences(tx: Tx, { userId, profileId, pairing }: ScopeKey & { pairing: GroupingPairing }) {
  const { sourceId } = pairing
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT a.id FROM ai_people_faces a
    JOIN ai_results r ON r.id=a.result_id AND r.user_id=a.user_id AND r.profile_id=a.profile_id AND r.file_id=a.file_id
    JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    WHERE a.user_id=${userId} AND a.profile_id=${profileId} AND a.ignored=FALSE
      AND NOT COALESCE(${eligibleResultSql()}, FALSE)
    AND (a.cluster_id=${sourceId} OR a.suggestion=${sourceId} OR a.alternative=${sourceId}
      OR EXISTS (SELECT 1 FROM ai_people_rejections rej WHERE rej.user_id=a.user_id AND rej.profile_id=a.profile_id
        AND rej.face_id=a.id AND rej.cluster_id=${sourceId})) LIMIT 1`
  return rows.length > 0
}

export async function migrateIgnoredRejectionsOutsideBook(tx: Tx, { userId, profileId, sourceId, targetId,
  representedFaceIds }: ScopeKey & { sourceId: string; targetId: string; representedFaceIds: ReadonlySet<string> }): Promise<Array<{ before: Face; after: Face }>> {
  const rows = await tx.aiPeopleFace.findMany({
    where: { userId, profileId, ignored: true, rejections: { some: { clusterId: sourceId } } },
    include: { rejections: { orderBy: { clusterId: 'asc' }, select: { clusterId: true } } },
  })
  const outside = rows.filter(row => !representedFaceIds.has(row.id))
  if (!outside.length) return []
  const before = outside.map(readFace)
  const after = before.map(face => ({ ...face, rejected: [...new Set(face.rejected.map(id => id === sourceId ? targetId : id))] }))
  const afterById = new Map(after.map(face => [face.id, face]))
  const faceIds = before.map(face => face.id)
  await tx.aiPeopleRejection.createMany({
    data: faceIds.map(faceId => ({ userId, profileId, faceId, clusterId: targetId })),
    skipDuplicates: true,
  })
  await tx.aiPeopleRejection.deleteMany({ where: { userId, profileId, clusterId: sourceId, faceId: { in: faceIds } } })
  return before.flatMap(face => {
    const migrated = afterById.get(face.id)
    return migrated === undefined ? [] : [{ before: face, after: migrated }]
  })
}

export function mergeHistoryBooks({ before, after, dormantRejections }: {
  before: Book; after: Book; dormantRejections: Array<{ before: Face; after: Face }>
}) {
  if (!dormantRejections.length) return { before, after }
  return {
    before: { ...before, faces: { ...before.faces, ...Object.fromEntries(dormantRejections.map(row => [row.before.id, row.before])) } },
    after: { ...after, faces: { ...after.faces, ...Object.fromEntries(dormantRejections.map(row => [row.after.id, row.after])) } },
  }
}

export function mergeEvidenceResultIds(before: Book, after: Book): string[] {
  return Object.values(before.faces).filter(face => face.ignored !== true && getFace(after.faces, face.id) !== face)
    .map(face => face.resultId)
}

async function commitMerge(
  tx: Tx,
  decision: Decision & { personId: string; pairing: GroupingPairing },
) {
  const { userId, profileId, config, evidence, nextRevision: revision, pairing } = decision
  // WHY: Re-derive on the locked book; an external pairing is applied only when it still matches.
  const data = await inventory(tx, { userId, profileId, config })
  const { book, active } = data
  const current = proposeMerge(book, { ...evidence, target: decision.personId, active })
  if (current === undefined || !samePairing(pairing, { personId: current.personId, sourceId: current.sourceId })) return false
  if (current.needsReview) return await askAboutNames(tx, { userId, profileId, data, proposal: current })
  if (await hasUnavailableMergeReferences(tx, decision)) return false
  const after = applyMerge(book, { active, merge: pairing })
  const resultIds = mergeEvidenceResultIds(book, after)
  if (!await evidenceCurrent(tx, { ...decision, resultIds, lock: true })) return false
  const dormantRejections = await migrateIgnoredRejectionsOutsideBook(tx, { userId, profileId, sourceId: pairing.sourceId,
    targetId: pairing.personId, representedFaceIds: new Set(Object.keys(book.faces)) })
  const delta = await save(tx, { userId, profileId, before: book, after })
  const history = mergeHistoryBooks({ before: book, after, dormantRejections })
  await recordOperation(tx, { userId, profileId, revision, kind: 'auto-merge', ...history, active, merge: pairing })
  await scheduleEdit(tx, { userId, profileId, revision, active: data.indexed, ids: Object.keys(delta.faces) })
  return true
}

type Current = { book: Book; active: Set<string>; indexed: Set<string> }

function assertCurrent({ book, indexed }: Current, { evidence, target }: Pick<Gathered, 'evidence' | 'target'>): void {
  const face = getFace(book.faces, target.id)
  if (!face || face.ignored === true || !indexed.has(target.id) ||
    [...evidence.vectors.keys()].some((id) => !indexed.has(id))) throw conflict()
}

function mergeCandidate(
  { book }: Current,
  { external, target }: Decision,
): { personId: string; pairing: GroupingPairing } | undefined {
  const personId = getFace(book.faces, target.id)?.personId
  if (personId === null || personId === undefined) return undefined
  if (external !== null) return external.pairing === null ? undefined : { personId, pairing: external.pairing }
  return undefined
}

async function decide(tx: Tx, decision: Decision): Promise<boolean | null> {
  const { userId, profileId, evidence, target } = decision
  if (!await evidenceCurrent(tx, { ...decision, resultIds: evidence.resultIds, lock: true })) throw conflict()
  const current = await inventory(tx, { ...decision, resultIds: evidence.resultIds })
  assertCurrent(current, decision)
  if (getFace(current.book.faces, target.id)?.personId !== decision.personId) return null
  if (!await claim(tx, { userId, profileId, target })) return null
  const candidate = mergeCandidate(current, decision)
  if (candidate && await commitMerge(tx, { ...decision, ...candidate })) return true
  const next = match(current.book, { ...evidence, target: target.id })
  const delta = await save(tx, { userId, profileId, before: current.book, after: next })
  const changed = Object.keys(delta.faces).length > 0 || Object.keys(delta.people).length > 0
  if (changed || target.pass === 0) {
    const ids = [...evidence.candidates].filter((id) => id !== target.id && !getFace(current.book.faces, id)?.skipped)
    await enqueue(tx, { userId, profileId,
      revision: followUpRevision({ currentRevision: decision.revision, nextRevision: decision.nextRevision, changed }),
      ids, pass: target.pass + 1 })
  }
  return changed
}

async function runBatch(context: Context) {
  const { userId, profileId, revision } = context
  const batch = await targets(prisma, context)
  if (!batch.length || !await hasConsent(context) || await hasIncompleteIndex(prisma, context)) return
  if (await runLinkage(context, { batch, signal: groupingSignal(), consent: () => hasConsent(context) })) return
  const { ready, deferred } = await gather(context, batch)
  await prisma.$transaction(async tx => {
    const state = await lockWorkScope(tx, context)
    if (!state || state.workKey !== decisionKey(context) || state.cursor !== null || await hasIncompleteIndex(tx, context)) return
    await defer(tx, { userId, profileId, batch: deferred })
    let nextRevision = revision
    for (const decision of ready) {
      const changed = await decide(tx, { ...context, nextRevision: nextRevision + 1, ...decision })
      if (changed === null) continue
      if (changed) nextRevision++
    }
    if (nextRevision !== revision) await tx.aiPeopleState.update({ where: { userId }, data: { revision: nextRevision } })
    await tx.aiPeopleScope.update({ where: scopeWhere(context), data: { failed: false, lastSyncAt: new Date() } })
  }, readCommitted)
}

function eligibleScopes(includeMissing = false) {
  return Prisma.sql`FROM ai_owner_profiles p JOIN ai_people_states o ON o.user_id=p.user_id AND o.enabled=TRUE
    LEFT JOIN ai_people_scopes s ON s.user_id=p.user_id AND s.profile_id=p.profile_id
    JOIN users u ON u.id=p.user_id AND u.role='admin' AND u.status='active'
    JOIN ai_vector_policies v ON v.user_id=p.user_id AND v.face=TRUE
    WHERE p.retain_index=TRUE AND p.disposition='available'
      AND (s.enabled=TRUE ${includeMissing ? Prisma.sql`OR s.user_id IS NULL` : Prisma.empty})`
}

async function syncScope(context: Context) {
  if (await reconcileAvailability(context)) return
  if (!await prepare(context)) await runBatch(context)
}

async function seedScope(context: Context) {
  await prisma.$transaction(async tx => {
    await lockWorkScope(tx, { ...context, createMissing: true })
  }, readCommitted)
}

async function markFailed(context: Context) {
  await prisma.$transaction(async tx => {
    const state = await lockWorkScope(tx, context)
    if (state && !state.failed) await tx.aiPeopleScope.update({ where: scopeWhere(context), data: { failed: true } })
  }, readCommitted)
}

async function runScope(config: PeopleConfig, key: ScopeKey) {
  const space = matchingSpace(config, key.profileId)
  if (!space) return
  // WHY: A prior scope on this page may have advanced the same owner's revision.
  const snapshots = await prisma.$queryRaw<(WorkSnapshot & { unseeded: number })[]>`
    SELECT p.user_id AS userId, p.profile_id AS profileId, o.revision, p.scope_epoch AS scopeEpoch, (s.user_id IS NULL) AS unseeded
    ${eligibleScopes(true)} AND p.user_id=${key.userId} AND p.profile_id=${key.profileId}`
  const snapshot = snapshots.at(0)
  if (snapshot === undefined) return
  const context = { ...snapshot, config, space }
  try {
    if (snapshot.unseeded) await seedScope(context)
    await withPeoplePolicy(key.profileId, () => syncScope(context))
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'PEOPLE_CONFLICT')) await markFailed(context)
  }
}

export function startPeople(config: PeopleConfig) {
  let after: ScopeKey = { userId: '', profileId: '' }
  let availabilityAfter: ScopeKey = { userId: '', profileId: '' }
  async function tick() {
    try {
      availabilityAfter = (await reconcileAvailabilityPage(availabilityAfter)).after
      const spaces = config.spaces.filter(space => matchingSpace(config, space.profileId))
      if (!spaces.length) return
      const scopes = await prisma.$queryRaw<ScopeKey[]>`
        SELECT p.user_id AS userId, p.profile_id AS profileId ${eligibleScopes(true)}
        AND p.profile_id IN (${Prisma.join(spaces.map(space => space.profileId))})
        AND (p.user_id>${after.userId} OR (p.user_id=${after.userId} AND p.profile_id>${after.profileId}))
        ORDER BY p.user_id, p.profile_id LIMIT ${SCOPE_PAGE_SIZE}`
      const owners = new Set<string>()
      for (const scope of scopes) {
        after = scope
        try { await runScope(config, scope) } catch { console.warn('{"event":"ai_people_sync_unavailable"}') }
        owners.add(scope.userId)
      }
      for (const userId of owners) await pruneHistory(prisma, userId)
      if (scopes.length < SCOPE_PAGE_SIZE) after = { userId: '', profileId: '' }
    } catch { console.warn('{"event":"ai_people_sync_unavailable"}') }
    finally { setTimeout(() => { void tick() }, config.intervalMs).unref() }
  }
  void tick()
}
