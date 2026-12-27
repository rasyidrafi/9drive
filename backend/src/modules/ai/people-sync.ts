import { Prisma, type AiPeopleState } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { access, conflict, inventory, save, writer, type Tx } from './people-repository.js'
import { applyMerge, proposeMerge } from './people/auto-merge.js'
import { GroupingDispatchError, externalMergeProposal, type ExternalProposal, type GroupingPairing, samePairing } from './people-remote.js'
import { askAboutNames } from './people/questions.js'
import type { PeopleConfig } from './people/config.js'
import { match } from './people/match.js'
import { pruneHistory, recordOperation } from './people/operations.js'
import { cleanSources, hasIncompleteIndex, prepare, reconcileAvailability } from './people-source-work.js'
import { getFace } from './people/match-evidence.js'
import type { Book } from './people/types.js'
import { batchRetriever } from './people/sync-matching.js'
import { claim, defer, enqueue, scheduleEdit, targets, type Target } from './people/work.js'
import { gatherAvailable } from './people/grouping-deferral.js'

const OWNER_PAGE_SIZE = 16
const GROUPING_TIMEOUT_MS = 30_000
type Context = { config: PeopleConfig; userId: string }
type Evidence = Awaited<ReturnType<ReturnType<typeof batchRetriever>>>
type Gathered = { target: Target; evidence: Evidence; external: ExternalProposal | null; personId: string | null }
type Decision = Context & Gathered & { revision: number }

function groupingSignal(): AbortSignal {
  return AbortSignal.timeout(GROUPING_TIMEOUT_MS)
}

async function hasConsent(userId: string): Promise<boolean> {
  const owner = await access(prisma, userId)
  return owner.enabled && owner.indexing
}

async function gather(context: Context, batch: Target[]) {
  const jobIds = batch.map(row => row.jobId)
  const { book, active, indexed } = await inventory(prisma, { ...context, jobIds })
  const retrieve = batchRetriever(context)
  return await gatherAvailable(batch, async (target, proposalUnavailable): Promise<Gathered> => {
    const face = getFace(book.faces, target.id)
    if (!face || !indexed.has(face.id)) throw conflict()
    if (proposalUnavailable && face.personId !== null) throw new GroupingDispatchError()
    const evidence = await retrieve(face)
    if (evidence.retry) throw new Error('People evidence temporarily unavailable')
    const external = face.personId === null ? null
      : await externalMergeProposal({
        userId: context.userId,
        book,
        input: {
          target: face.personId,
          mergePeers: evidence.mergePeers,
          vectors: evidence.vectors,
          complete: evidence.complete,
          active,
        },
        signal: groupingSignal(),
        check: () => hasConsent(context.userId),
      })
    return { target, evidence, external, personId: face.personId }
  })
}

async function lockEvidence(tx: Tx, { userId, evidence }: Decision) {
  const ids = [...new Set(evidence.jobIds)]
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT j.id FROM ai_jobs j JOIN files f ON f.id=j.file_id AND f.user_id=j.user_id
    JOIN ai_people_sources s ON s.job_id=j.id AND s.user_id=j.user_id AND s.version=j.updated_at
    JOIN ai_vector_entries e ON e.job_id=j.id AND e.user_id=j.user_id AND e.source_updated_at=j.updated_at
    WHERE j.user_id=${userId} AND j.id IN (${Prisma.join(ids)}) AND f.status='active' AND f.deleted_at IS NULL
    AND j.status='completed' AND e.state='indexed' AND e.collection=s.space FOR SHARE`
  if (rows.length !== ids.length) throw conflict()
}

async function commitMerge(
  tx: Tx,
  decision: Decision & { personId: string; pairing: GroupingPairing },
) {
  const { userId, config, evidence, revision, pairing } = decision
  // WHY: Re-derive on the locked book; an external pairing is applied only when it still matches.
  const data = await inventory(tx, { userId, config })
  const { book, active } = data
  const current = proposeMerge(book, { ...evidence, target: decision.personId, active })
  if (current === undefined || !samePairing(pairing, { personId: current.personId, sourceId: current.sourceId })) return false
  if (current.needsReview) return await askAboutNames(tx, { userId, data, proposal: current })
  const after = applyMerge(book, { active, merge: pairing })
  const delta = await save(tx, { userId, before: book, after })
  await recordOperation(tx, { userId, revision, kind: 'auto-merge', before: book, after, merge: pairing })
  await scheduleEdit(tx, { userId, revision, active, ids: Object.keys(delta.faces) })
  return true
}

type Current = { book: Book; active: Set<string>; indexed: Set<string> }

function assertCurrent({ book, indexed }: Current, { evidence, target }: Decision): void {
  const face = getFace(book.faces, target.id)
  if (!face || !indexed.has(target.id) || [...evidence.candidates].some((id) => !indexed.has(id))) throw conflict()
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
  const { userId, evidence, revision, target } = decision
  await lockEvidence(tx, decision)
  const current = await inventory(tx, { ...decision, jobIds: evidence.jobIds })
  assertCurrent(current, decision)
  if (getFace(current.book.faces, target.id)?.personId !== decision.personId) return null
  if (!await claim(tx, { userId, target })) return null
  const candidate = mergeCandidate(current, decision)
  if (candidate && await commitMerge(tx, { ...decision, ...candidate })) return true
  const next = match(current.book, { ...evidence, target: target.id })
  const delta = await save(tx, { userId, before: current.book, after: next })
  const changed = Object.keys(delta.faces).length > 0 || Object.keys(delta.people).length > 0
  if (changed || target.pass === 0) {
    const ids = [...evidence.candidates].filter((id) => id !== target.id && !getFace(current.book.faces, id)?.skipped)
    await enqueue(tx, { userId, revision, ids, pass: target.pass + 1 })
  }
  return changed
}

async function runBatch(config: PeopleConfig, state: AiPeopleState) {
  const { userId, revision } = state
  const batch = await targets(prisma, userId)
  if (!batch.length || await hasIncompleteIndex(prisma, userId)) return
  const { ready, deferred } = await gather({ userId, config }, batch)
  await prisma.$transaction(async tx => {
    const owner = await writer(tx, { userId, revision })
    if (!owner.enabled || !owner.indexing || await hasIncompleteIndex(tx, userId)) return
    await defer(tx, { userId, batch: deferred })
    let nextRevision = revision
    for (const decision of ready) {
      const changed = await decide(tx, { userId, config, revision: nextRevision + 1, ...decision })
      if (changed === null) continue
      if (changed) nextRevision++
    }
    await tx.aiPeopleState.update({ where: { userId }, data: { revision: nextRevision, failed: false, lastSyncAt: new Date() } })
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
}

export async function syncOwner(config: PeopleConfig, userId: string) {
  await cleanSources(userId)
  await pruneHistory(prisma, userId)
  const owner = await access(prisma, userId)
  if (!owner.enabled || !owner.indexing || !owner.state) return
  if (await reconcileAvailability(owner.state)) return
  if (!await prepare(config, owner.state)) await runBatch(config, owner.state)
}

export function startPeople(config: PeopleConfig) {
  let after = ''
  async function tick() {
    try {
      const owners = await prisma.aiPeopleState.findMany({ where: { userId: { gt: after }, user: { role: 'admin', status: 'active' } },
        orderBy: { userId: 'asc' }, take: OWNER_PAGE_SIZE, select: { userId: true, revision: true } })
      for (const { userId, revision } of owners) {
        after = userId
        try { await syncOwner(config, userId) } catch {
          await prisma.aiPeopleState.updateMany({ where: { userId, revision, enabled: true, failed: false }, data: { failed: true } })
        }
      }
      if (owners.length < OWNER_PAGE_SIZE) after = ''
    } catch { console.warn('{"event":"ai_people_sync_unavailable"}') }
    finally { setTimeout(() => { void tick() }, config.intervalMs).unref() }
  }
  void tick()
}
