import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { eligibleMediaSql } from './media-task-policy.js'
import type { PeopleConfig } from './people/config.js'
import type { Book, Face, Person } from './people/types.js'
import { parseUndoEntry } from './people/undo-entry.js'

export type Tx = Prisma.TransactionClient
export const digest = (values: unknown) =>
  createHash('sha256').update(JSON.stringify(values)).digest('hex')
export const conflict = () =>
  new HttpError(
    HTTP.CONFLICT,
    'PEOPLE_CONFLICT',
    'People changed. Refresh and review your selection.',
  )
export const missing = () =>
  new HttpError(HTTP.NOT_FOUND, 'PEOPLE_NOT_FOUND', 'People item not found.')
export const locked = () =>
  new HttpError(HTTP.FORBIDDEN, 'PEOPLE_DISABLED', 'Enable face indexing and People first.')

export async function access(tx: Tx, userId: string) {
  const owner = await tx.user.findFirst({
    where: { id: userId, role: 'admin', status: 'active' },
    select: { aiVectorPolicy: { select: { face: true } }, aiPeopleState: true },
  })
  if (!owner) throw locked()
  const state = owner.aiPeopleState
  return {
    state,
    indexing: !!owner.aiVectorPolicy?.face,
    enabled: !!state?.enabled,
    revision: state?.revision ?? 0,
  }
}

// WHY: Serialize People writes for this owner and hold consent stable until commit.
export async function writer(tx: Tx, { userId, revision }: { userId: string; revision: number }) {
  await tx.$executeRaw`INSERT IGNORE INTO ai_people_states (user_id) VALUES (${userId})`
  await tx.$queryRaw`SELECT revision FROM ai_people_states WHERE user_id = ${userId} FOR UPDATE`
  await tx.$queryRaw`SELECT face FROM ai_vector_policies WHERE user_id = ${userId} FOR SHARE`
  const owner = await access(tx, userId)
  if (owner.revision !== revision) throw conflict()
  return owner
}

type SourceRow = {
  id: string
  fileId: string
  version: Date
  modelId: string
  modelRevision: string
  status: string
  deletedAt: Date | null
  date: Date
  saved: Date | null
  space: string | null
  faces: Face[] | null
  ready: number
}

function loadSources(tx: Tx, userId: string) {
  return tx.$queryRaw<SourceRow[]>`
    SELECT j.id, j.file_id AS fileId, j.updated_at AS version, j.model_id AS modelId, j.model_revision AS modelRevision,
      f.status, f.deleted_at AS deletedAt, f.gallery_at AS date, s.version AS saved, s.space, s.faces,
      IF(e.state IN ('indexed','failed') AND e.source_updated_at=j.updated_at AND e.collection=s.space,1,0) AS ready
    FROM ai_jobs j JOIN files f ON f.id=j.file_id AND j.user_id=f.user_id
    LEFT JOIN ai_people_sources s ON s.job_id=j.id AND s.user_id=j.user_id
    LEFT JOIN ai_vector_entries e ON e.job_id=j.id AND e.user_id=j.user_id
    WHERE j.user_id=${userId} AND j.task='face.analysis' AND j.status='completed' AND ${eligibleMediaSql()}
    ORDER BY j.id`
}

type SourceInventory = Omit<Inventory, 'book'> & { faces: Map<string, Face> }

function recordFaces(data: SourceInventory, { row, live }: { row: SourceRow; live: boolean }) {
  if (live) data.dates.set(row.fileId, row.date)
  for (const face of row.faces ?? []) {
    if (face.jobId !== row.id || face.fileId !== row.fileId || face.space !== row.space) continue
    data.faces.set(face.id, face)
    if (!live) continue
    data.active.add(face.id)
    if (Number(row.ready)) data.indexed.add(face.id)
  }
}

function recordSource(
  data: SourceInventory,
  { row, config }: { row: SourceRow; config: PeopleConfig },
) {
  const space = config.spaces.find(
    (candidate) =>
      candidate.modelId === row.modelId && candidate.modelRevision === row.modelRevision,
  )
  const live = row.status === 'active' && !row.deletedAt && !!space
  if (
    !row.saved ||
    row.saved.getTime() !== row.version.getTime() ||
    row.space !== space?.collection
  ) {
    if (row.saved && space) data.stale.push(row.id)
    if (live) data.need.push(row.id)
    return
  }
  recordFaces(data, { row, live })
}

export type Inventory = {
  book: Book
  active: Set<string>
  dates: Map<string, Date>
  need: string[]
  stale: string[]
  indexed: Set<string>
}

export async function inventory(
  tx: Tx,
  { userId, config }: { userId: string; config: PeopleConfig },
): Promise<Inventory> {
  const data: SourceInventory = {
    faces: new Map(),
    active: new Set(),
    dates: new Map(),
    need: [],
    stale: [],
    indexed: new Set(),
  }
  const people = await tx.aiPerson.findMany({
    where: { userId },
    select: { id: true, name: true, hidden: true, coverId: true },
  })
  for (const row of await loadSources(tx, userId)) recordSource(data, { row, config })
  const { faces, ...sources } = data
  return {
    ...sources,
    book: {
      people: Object.fromEntries(people.map((person) => [person.id, person])),
      faces: Object.fromEntries(faces),
    },
  }
}

// WHY: Undo changed rows only, without erasing unrelated uploads or recreating missing sources.
type Inverse = { people: Record<string, Person | null>; faces: Record<string, Face> }
export function inverse(before: Book, after: Book): Inverse {
  const previousPeople = new Map(Object.entries(before.people))
  const currentPeople = new Map(Object.entries(after.people))
  const people = new Map<string, Person | null>()
  for (const id of new Set([...previousPeople.keys(), ...currentPeople.keys()])) {
    const person = previousPeople.get(id)
    if (!isDeepStrictEqual(person, currentPeople.get(id))) people.set(id, person ?? null)
  }
  const currentFaces = new Map(Object.entries(after.faces))
  const faces = Object.values(before.faces)
    .filter((face) => !isDeepStrictEqual(face, currentFaces.get(face.id)))
    .map<[string, Face]>((face) => [face.id, face])
  return { people: Object.fromEntries(people), faces: Object.fromEntries(faces) }
}
function repairReferences(face: Face, people: ReadonlyMap<string, Person>) {
  if (face.personId !== null && face.personId !== '' && !people.has(face.personId)) {
    if (face.confirmed) throw conflict()
    face.personId = null
  }
  if (face.suggestion !== null && face.suggestion !== '' && !people.has(face.suggestion))
    face.suggestion = null
  face.rejected = face.rejected.filter((id) => people.has(id))
}

function restorePeople(
  people: Map<string, Person>,
  { saved, active }: { saved: Inverse['people']; active: Set<string> },
) {
  for (const [id, person] of Object.entries(saved)) {
    if (person && person.id !== id) throw conflict()
    const coverId = person?.coverId
    if (coverId != null && coverId !== '' && !active.has(coverId)) throw conflict()
    if (person) people.set(id, person)
    else people.delete(id)
  }
}

function sameSource(face: Face, current: Face) {
  return (
    face.id === current.id &&
    face.jobId === current.jobId &&
    face.fileId === current.fileId &&
    face.slot === current.slot &&
    face.space === current.space
  )
}

export function restore(book: Book, { active, entry }: { active: Set<string>; entry: unknown }) {
  const saved = parseUndoEntry(entry)
  if (!saved) throw conflict()
  const next = structuredClone(book)
  const people = new Map(Object.entries(next.people))
  const faces = new Map(Object.entries(next.faces))
  restorePeople(people, { saved: saved.people, active })
  for (const [id, face] of Object.entries(saved.faces)) {
    const current = faces.get(id)
    if (current === undefined || !active.has(id) || !sameSource(face, current)) throw conflict()
    faces.set(id, face)
  }
  for (const face of faces.values()) repairReferences(face, people)
  return { people: Object.fromEntries(people), faces: Object.fromEntries(faces) }
}
export async function save(
  tx: Tx,
  { userId, before, after }: { userId: string; before: Book; after: Book },
) {
  const delta = inverse(before, after)
  const people = new Map(Object.entries(after.people))
  for (const [id, previous] of Object.entries(delta.people)) {
    const person = people.get(id)
    if (person === undefined) await tx.aiPerson.deleteMany({ where: { userId, id } })
    else if (previous === null) await tx.aiPerson.create({ data: { userId, ...person } })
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
