import { Prisma, type AiPeopleState } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { access, conflict, inventory, save, writer, type Tx } from './people-repository.js'
import { autoMerge, proposeMerge } from './people/auto-merge.js'
import { askAboutNames } from './people/questions.js'
import type { PeopleConfig } from './people/config.js'
import { match } from './people/match.js'
import { pruneHistory, recordOperation } from './people/operations.js'
import { cleanSources, hasIncompleteIndex, prepare, reconcileAvailability } from './people-source-work.js'
import { getFace } from './people/match-evidence.js'
import { batchRetriever } from './people/sync-matching.js'
import { claim, enqueue, scheduleEdit, targets, type Target } from './people/work.js'

const OWNER_PAGE_SIZE = 16
type Context = { config: PeopleConfig; userId: string }
type Evidence = Awaited<ReturnType<ReturnType<typeof batchRetriever>>>
type Decision = Context & { target: Target; evidence: Evidence; revision: number }

async function gather(context: Context, batch: Target[]) {
  const jobIds = batch.map(row => row.jobId)
  const { book, indexed } = await inventory(prisma, { ...context, jobIds })
  const decisions = []
  const retrieve = batchRetriever(context)
  for (const target of batch) {
    const face = getFace(book.faces, target.id)
    if (!face || !indexed.has(face.id)) throw conflict()
    const evidence = await retrieve(face)
    if (evidence.retry) throw new Error('People evidence temporarily unavailable')
    decisions.push({ target, evidence })
  }
  return decisions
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

async function commitMerge(tx: Tx, decision: Decision & { personId: string }) {
  const { userId, config, personId, evidence, revision } = decision
  // WHY: Only a coherent representative proposal warrants checking the whole union, including dormant vetoes.
  const data = await inventory(tx, { userId, config })
  const { book, active } = data
  const proposal = proposeMerge(book, { ...evidence, target: personId, active })
  if (proposal?.needsReview) return await askAboutNames(tx, { userId, data, proposal })
  const merge = autoMerge(book, { ...evidence, target: personId, active })
  if (!merge) return false
  const delta = await save(tx, { userId, before: book, after: merge.book })
  await recordOperation(tx, { userId, revision, kind: 'auto-merge', before: book, after: merge.book, merge })
  await scheduleEdit(tx, { userId, revision, active, ids: Object.keys(delta.faces) })
  return true
}

async function decide(tx: Tx, decision: Decision) {
  const { userId, config, evidence, target, revision } = decision
  await lockEvidence(tx, decision)
  const { book, active, indexed } = await inventory(tx, { userId, config, jobIds: evidence.jobIds })
  const face = getFace(book.faces, target.id)
  if (!face || !indexed.has(face.id) || [...evidence.candidates].some(id => !indexed.has(id))) throw conflict()
  const personId = face.personId
  if (personId !== null && proposeMerge(book, { ...evidence, target: personId, active }) &&
    await commitMerge(tx, { ...decision, personId })) return true
  const next = match(book, { ...evidence, target: target.id })
  const delta = await save(tx, { userId, before: book, after: next })
  const changes = Object.keys(delta.faces)
  const changed = changes.length > 0 || Object.keys(delta.people).length > 0
  if (changed || target.pass === 0) {
    const ids = [...evidence.candidates].filter(id => id !== target.id && !getFace(book.faces, id)?.skipped)
    await enqueue(tx, { userId, revision, ids, pass: target.pass + 1 })
  }
  return changed
}

async function runBatch(config: PeopleConfig, state: AiPeopleState) {
  const { userId, revision } = state
  const batch = await targets(prisma, userId)
  if (!batch.length || await hasIncompleteIndex(prisma, userId)) return
  const decisions = await gather({ userId, config }, batch)
  await prisma.$transaction(async tx => {
    const owner = await writer(tx, { userId, revision })
    if (!owner.enabled || !owner.indexing || await hasIncompleteIndex(tx, userId)) return
    await claim(tx, { userId, batch })
    let nextRevision = revision
    for (const decision of decisions) {
      if (await decide(tx, { userId, config, revision: nextRevision + 1, ...decision })) nextRevision++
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
