import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Prisma } from '@prisma/client'
import { HttpError } from '../../../utils/http-error.js'
import { eligibleMediaSql } from '../media-task-policy.js'
import type { PeopleConfig } from './config.js'
import type { Book, Face, Person } from './types.js'

export type Tx = Prisma.TransactionClient
export const digest = (values: unknown) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
export const conflict = () => new HttpError(409, 'PEOPLE_CONFLICT', 'People changed. Refresh and review your selection.')
export const missing = () => new HttpError(404, 'PEOPLE_NOT_FOUND', 'People item not found.')
export const locked = () => new HttpError(403, 'PEOPLE_DISABLED', 'Enable face indexing and People first.')

export async function access(tx: Tx, userId: string) {
  const owner = await tx.user.findFirst({ where: { id: userId, role: 'admin', status: 'active' },
    select: { aiVectorPolicy: { select: { face: true } }, aiPeopleState: true } })
  if (!owner) throw locked()
  const state = owner.aiPeopleState
  return { state, indexing: !!owner.aiVectorPolicy?.face, enabled: !!state?.enabled, revision: state?.revision ?? 0 }
}

// Lock this owner only. No network request or image decoding runs inside a transaction.
export async function writer(tx: Tx, userId: string, revision: number) {
  await tx.$executeRaw`INSERT IGNORE INTO ai_people_states (user_id) VALUES (${userId})`
  await tx.$queryRaw`SELECT revision FROM ai_people_states WHERE user_id = ${userId} FOR UPDATE`
  await tx.$queryRaw`SELECT face FROM ai_vector_policies WHERE user_id = ${userId} FOR SHARE`
  const owner = await access(tx, userId)
  if (owner.revision !== revision) throw conflict()
  return owner
}

export async function inventory(tx: Tx, userId: string, config: PeopleConfig) {
  const book: Book = { people: {}, faces: {} }
  const dates = new Map<string, Date>()
  const active = new Set<string>()
  const stale: string[] = []
  const need: string[] = []
  const indexed = new Set<string>()
  const people = await tx.aiPerson.findMany({ where: { userId }, select: { id: true, name: true, hidden: true, coverId: true } })
  for (const person of people) book.people[person.id] = person
  const rows = await tx.$queryRaw<Array<{id:string; fileId:string; version:Date; modelId:string; modelRevision:string;
    status:string; deletedAt:Date|null; date:Date; saved:Date|null; space:string|null; faces:Face[]|null; ready:number}>>`
    SELECT j.id, j.file_id AS fileId, j.updated_at AS version, j.model_id AS modelId, j.model_revision AS modelRevision,
      f.status, f.deleted_at AS deletedAt, f.gallery_at AS date, s.version AS saved, s.space, s.faces,
      IF(e.state IN ('indexed','failed') AND e.source_updated_at=j.updated_at AND e.collection=s.space,1,0) AS ready
    FROM ai_jobs j JOIN files f ON f.id=j.file_id AND j.user_id=f.user_id
    LEFT JOIN ai_people_sources s ON s.job_id=j.id AND s.user_id=j.user_id
    LEFT JOIN ai_vector_entries e ON e.job_id=j.id AND e.user_id=j.user_id
    WHERE j.user_id=${userId} AND j.task='face.analysis' AND j.status='completed' AND ${eligibleMediaSql()}
    ORDER BY j.id`
  for (const row of rows) {
    const space = config.spaces.find(s => s.modelId === row.modelId && s.modelRevision === row.modelRevision)
    const live = row.status === 'active' && !row.deletedAt && !!space
    if (!row.saved || row.saved.getTime() !== row.version.getTime() || row.space !== space?.collection) {
      if (row.saved && space) stale.push(row.id)
      if (live) need.push(row.id)
      continue
    }
    if (live) dates.set(row.fileId, row.date)
    for (const face of row.faces ?? []) {
      if (face.jobId !== row.id || face.fileId !== row.fileId || face.space !== row.space) continue
      book.faces[face.id] = face
      if (live) {
        active.add(face.id)
        if (Number(row.ready)) indexed.add(face.id)
      }
    }
  }
  return { book, active, dates, need, stale, indexed }
}
export type Inventory = Awaited<ReturnType<typeof inventory>>

// Store just the inverse for changed rows. An unrelated new upload does not
// get erased by undo. Never re-create a missing source from history.
type Inverse = { people: Record<string, Person | null>; faces: Record<string, Face> }
export function inverse(before: Book, after: Book): Inverse {
  const delta: Inverse = { people: {}, faces: {} }
  for (const id of new Set([...Object.keys(before.people), ...Object.keys(after.people)])) {
    if (!isDeepStrictEqual(before.people[id], after.people[id])) delta.people[id] = before.people[id] ?? null
  }
  for (const face of Object.values(before.faces)) {
    if (!isDeepStrictEqual(face, after.faces[face.id])) delta.faces[face.id] = face
  }
  return delta
}
export function restore(book: Book, active: Set<string>, entry: unknown) {
  if (!entry) throw conflict()
  const delta = entry as Inverse
  const next = structuredClone(book)
  for (const [id, person] of Object.entries(delta.people)) {
    if (person?.coverId && !active.has(person.coverId)) throw conflict()
    if (person) next.people[id] = person
    else delete next.people[id]
  }
  for (const face of Object.values(delta.faces)) {
    if (!active.has(face.id)) throw conflict()
    next.faces[face.id] = face
  }
  for (const face of Object.values(next.faces)) {
    if (face.personId && !next.people[face.personId]) {
      if (face.confirmed) throw conflict()
      face.personId = null
    }
    if (face.suggestion && !next.people[face.suggestion]) face.suggestion = null
    face.rejected = face.rejected.filter(id => next.people[id])
  }
  return next
}
export async function save(tx: Tx, userId: string, before: Book, after: Book) {
  const delta = inverse(before, after)
  for (const id of Object.keys(delta.people)) {
    const person = after.people[id]
    if (!person) await tx.aiPerson.deleteMany({ where: { userId, id } })
    else if (!before.people[id]) await tx.aiPerson.create({ data: { userId, ...person } })
    else await tx.aiPerson.update({ where: { userId, id }, data: person })
  }
  const jobs = new Map<string, Face[]>()
  for (const face of Object.values(delta.faces)) jobs.set(face.jobId, [])
  for (const face of Object.values(after.faces)) jobs.get(face.jobId)?.push(face)
  for (const [jobId, faces] of jobs) {
    await tx.aiPeopleSource.update({ where: { userId, jobId }, data: { faces } })
  }
  return delta
}
