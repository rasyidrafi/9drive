import { isDeepStrictEqual } from 'node:util'
import { Prisma } from '@prisma/client'
import { prisma } from '../../config/prisma.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import { conflict, inventory, save, type Tx } from './people-repository.js'
import { hasIncompleteIndex } from './people-source-work.js'
import { externalLinkage } from './people-remote.js'
import { loadSources } from './vector-source.js'
import type { Space } from './vector/types.js'
import type { PeopleConfig } from './people/config.js'
import { LINKAGE_LIMIT } from './people/linkage.js'
import { applyLinkage, linkagePlan, linkageWork } from './people/linkage-book.js'
import { lockWorkScope, scopeWhere, type WorkSnapshot } from './people/scope-work.js'
import { belongsToScope, canonicalFaces } from './people/sync-matching.js'
import type { Book } from './people/types.js'
import { decisionKey, type Target } from './people/work.js'

const LINKAGE_TIMEOUT = 30_000
const MIN_GROUP = 2
type Context = WorkSnapshot & { config: PeopleConfig; space: Space }
type Snapshot = { context: Context; book: Book; resultIds: string[]; pending: string[] }

export async function evidenceCurrent(tx: Tx, { userId, profileId, space, resultIds, lock }: Context & {
  resultIds: string[]; lock: boolean
}) {
  const ids = [...new Set(resultIds)]
  if (!ids.length) return false
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT r.id
    FROM ai_results r JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    JOIN ai_people_sources s ON s.result_id=r.id AND s.user_id=r.user_id AND s.profile_id=r.profile_id
      AND s.file_id=r.file_id AND s.version=r.completed_at AND s.available=TRUE
    JOIN ai_vector_entries e ON e.result_id=r.id AND e.user_id=r.user_id AND e.profile_id=r.profile_id
      AND e.source_updated_at=r.completed_at
    WHERE r.user_id=${userId} AND r.profile_id=${profileId} AND r.id IN (${Prisma.join(ids)})
      AND r.task='face.analysis' AND ${eligibleResultSql()} AND e.state='indexed' AND e.collection=${space.collection}
    ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty}`
  return rows.length === ids.length
}

async function vectorsFor({ context, book, resultIds }: Snapshot) {
  const rows = new Map(Object.values(book.faces).filter(face => face.ignored !== true && face.sampleIndex === undefined)
    .map(face => [face.id, face]))
  const vectors = new Map<string, number[]>()
  for (const source of await loadSources(context.userId, resultIds)) {
    if (!belongsToScope(source, context)) throw conflict()
    for (const { face, point } of canonicalFaces(source, { scope: context, rows })) vectors.set(face.id, point.vector)
  }
  if (vectors.size !== rows.size) throw conflict()
  return vectors
}

export async function claimLinkageWork(tx: Tx, { userId, profileId, revision, pending }: {
  userId: string; profileId: string; revision: number; pending: string[]
}) {
  const claimed = await tx.aiPeopleWork.deleteMany({ where: { userId, profileId, faceId: { in: pending },
    revision: { lte: revision }, readyAt: { lte: new Date() } } })
  return claimed.count > 0
}

async function commit(snapshot: Snapshot, after: Book): Promise<boolean> {
  const { context, book, resultIds, pending } = snapshot
  const { userId, profileId, revision } = context
  return await prisma.$transaction(async tx => {
    const state = await lockWorkScope(tx, context)
    if (!state || state.workKey !== decisionKey(context) || state.cursor !== null || await hasIncompleteIndex(tx, context)) return false
    if (!await evidenceCurrent(tx, { ...context, resultIds, lock: true })) throw conflict()
    const current = await inventory(tx, { userId, profileId, config: context.config })
    if (!isDeepStrictEqual(linkageBook(current), book)) throw conflict()
    if (!await claimLinkageWork(tx, { userId, profileId, revision, pending })) return false
    await save(tx, { userId, profileId, before: book, after })
    await tx.aiPeopleState.update({ where: { userId }, data: { revision: { increment: 1 } } })
    await tx.aiPeopleScope.update({ where: scopeWhere(context), data: { failed: false, lastSyncAt: new Date() } })
    return true
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: LINKAGE_TIMEOUT })
}

function linkageBook({ book, active, indexed }: Awaited<ReturnType<typeof inventory>>): Book | undefined {
  const canonical = Object.values(book.faces).filter(face => face.sampleIndex === undefined && face.ignored !== true)
  if (canonical.length > LINKAGE_LIMIT || canonical.length !== indexed.size) return
  // WHY: Manual samples have no vector but can veto co-visible matches to their assigned person.
  const faces = Object.fromEntries(Object.entries(book.faces).filter(([id, face]) => face.ignored !== true &&
    (indexed.has(id) || (active.has(id) && face.sampleIndex !== undefined && face.personId !== null))))
  return { ...book, faces }
}

// WHY: Use the bounded retrieval path for oversized galleries, never a truncated all-pairs matrix.
async function snapshotFor(context: Context, batch: Target[]): Promise<Snapshot | undefined> {
  const { userId, profileId, config } = context
  if (await prisma.aiPeopleFace.count({ where: { userId, profileId, ignored: false } }) > LINKAGE_LIMIT) return
  const book = linkageBook(await inventory(prisma, { userId, profileId, config }))
  if (!book) return
  const faces = Object.values(book.faces).filter(face => face.sampleIndex === undefined)
  const pending = linkageWork(book, batch.map(row => row.id))
  if (!pending) return
  return { context, book, pending, resultIds: [...new Set(faces.map(face => face.resultId))] }
}

export async function runLinkage(context: Context, { batch, signal, consent }: {
  batch: Target[]; signal: AbortSignal; consent: () => Promise<boolean>
}) {
  const snapshot = await snapshotFor(context, batch)
  if (!snapshot) return false
  const { book, resultIds } = snapshot
  const plan = linkagePlan(book, { profileId: context.profileId, vectors: await vectorsFor(snapshot) })
  const check = async () => await consent() && await evidenceCurrent(prisma, { ...context, resultIds, lock: false })
  const joins = plan.request.nodes.length < MIN_GROUP ? [] : await externalLinkage({ userId: context.userId, signal, check }, plan.request)
  return await commit(snapshot, applyLinkage(book, { plan, joins }))
}
