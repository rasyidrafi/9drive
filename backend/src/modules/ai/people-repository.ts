import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Prisma } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { eligibleMediaSql } from './media-task-policy.js'
import type { PeopleConfig } from './people/config.js'
import { faceData, faceDecision, personData, readFace, readPerson } from './people/storage-rows.js'
import type { Book, Face, Person } from './people/types.js'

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
  ready: number
}

type Scope = { userId: string; jobIds?: string[] }

function loadSources(tx: Tx, { userId, jobIds }: Scope) {
  const scope = jobIds === undefined ? Prisma.empty : Prisma.sql`AND j.id IN (${Prisma.join(jobIds)})`
  return tx.$queryRaw<SourceRow[]>`
    SELECT j.id, j.file_id AS fileId, j.updated_at AS version, j.model_id AS modelId, j.model_revision AS modelRevision,
      f.status, f.deleted_at AS deletedAt, f.gallery_at AS date, s.version AS saved, s.space,
      IF(e.state='indexed' AND e.source_updated_at=j.updated_at AND e.collection=s.space,1,0) AS ready
    FROM ai_jobs j JOIN files f ON f.id=j.file_id AND j.user_id=f.user_id
    LEFT JOIN ai_people_sources s ON s.job_id=j.id AND s.user_id=j.user_id
    LEFT JOIN ai_vector_entries e ON e.job_id=j.id AND e.user_id=j.user_id
    WHERE j.user_id=${userId} AND j.task='face.analysis' AND j.status='completed' AND ${eligibleMediaSql()} ${scope}
    ORDER BY j.id`
}

type SourceInventory = Omit<Inventory, 'book'> & { sources: Map<string, { live: boolean; ready: boolean }> }

function recordCurrentSource(data: SourceInventory, { row, live }: { row: SourceRow; live: boolean }) {
  if (live) data.dates.set(row.fileId, row.date)
  data.sources.set(row.id, { live, ready: !!Number(row.ready) })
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
  recordCurrentSource(data, { row, live })
}

export type Inventory = {
  book: Book
  active: Set<string>
  dates: Map<string, Date>
  need: string[]
  stale: string[]
  indexed: Set<string>
}

function relevantPeople(faces: Face[]) {
  const ids = new Set<string>()
  for (const face of faces) {
    for (const id of [face.personId, face.suggestion, face.alternative, ...face.rejected]) {
      if (id != null && id !== '') ids.add(id)
    }
  }
  return [...ids]
}

export async function inventory(
  tx: Tx,
  { userId, config, jobIds }: Scope & { config: PeopleConfig },
): Promise<Inventory> {
  const data: SourceInventory = {
    sources: new Map(),
    active: new Set(),
    dates: new Map(),
    need: [],
    stale: [],
    indexed: new Set(),
  }
  const { sources, ...result } = data
  if (jobIds?.length === 0) return { ...result, book: { people: {}, faces: {} } }
  for (const row of await loadSources(tx, { userId, jobIds })) recordSource(data, { row, config })
  const rows = await tx.aiPeopleFace.findMany({
    where: { userId, jobId: jobIds === undefined ? undefined : { in: jobIds } },
    orderBy: [{ jobId: 'asc' }, { slot: 'asc' }],
    include: { rejections: { orderBy: { personId: 'asc' }, select: { personId: true } } },
  })
  const faces = rows.flatMap((row) => {
    const source = sources.get(row.jobId)
    if (!source) return []
    if (source.live) data.active.add(row.id)
    if (source.live && source.ready) data.indexed.add(row.id)
    return [readFace(row)]
  })
  const ids = jobIds === undefined ? undefined : relevantPeople(faces)
  const people = ids?.length === 0 ? [] : await tx.aiPerson.findMany({
    where: { userId, id: ids === undefined ? undefined : { in: ids } },
    orderBy: { id: 'asc' },
  })
  return {
    ...result,
    book: {
      people: Object.fromEntries(people.map((person) => [person.id, readPerson(person)])),
      faces: Object.fromEntries(faces.map((face) => [face.id, face])),
    },
  }
}

type SourceInsert = { userId: string; jobId: string; version: Date; space: string; faces: Face[] }

function lockSources(tx: Tx, rows: SourceInsert[]) {
  const ids = rows.map(({ userId, jobId }) => Prisma.sql`(j.user_id=${userId} AND j.id=${jobId})`)
  return tx.$queryRaw<(Pick<SourceRow, 'id' | 'fileId' | 'version'> & { userId: string })[]>`
    SELECT j.id, j.user_id AS userId, j.file_id AS fileId, j.updated_at AS version
    FROM ai_jobs j JOIN files f ON f.id=j.file_id AND f.user_id=j.user_id
    WHERE (${Prisma.join(ids, ' OR ')}) AND j.task='face.analysis' AND j.status='completed'
      AND f.status='active' AND f.deleted_at IS NULL AND ${eligibleMediaSql()}
    FOR SHARE`
}

export async function insertSources(tx: Tx, rows: SourceInsert[]) {
  if (rows.length === 0) return
  const current = new Map((await lockSources(tx, rows)).map((row) => [row.id, row]))
  const sources = rows.map(({ userId, jobId, version, space, faces }) => {
    const job = current.get(jobId)
    if (!job || job.userId !== userId || job.version.getTime() !== version.getTime()) throw conflict()
    const { fileId } = job
    if (faces.some((face) => face.jobId !== jobId || face.fileId !== fileId || face.space !== space))
      throw conflict()
    return { userId, jobId, fileId, version, space }
  })
  await tx.aiPeopleSource.createMany({ data: sources })
  const faces = rows.flatMap((row) => row.faces.map((face) => faceData(row.userId, face)))
  if (faces.length > 0) await tx.aiPeopleFace.createMany({ data: faces })
  const rejections = rows.flatMap(({ userId, faces: sourceFaces }) => sourceFaces.flatMap((face) =>
    rejectionData(userId, { faceId: face.id, personIds: new Set(face.rejected) }),
  ))
  if (rejections.length > 0) await tx.aiPeopleRejection.createMany({ data: rejections })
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
function sameSource(face: Face, current: Face) {
  return (
    face.id === current.id &&
    face.jobId === current.jobId &&
    face.fileId === current.fileId &&
    face.slot === current.slot &&
    face.space === current.space &&
    face.quality === current.quality &&
    face.evidenceKey === current.evidenceKey &&
    isDeepStrictEqual(face.frames, current.frames)
  )
}

async function deletePeople(tx: Tx, { userId, ids }: { userId: string; ids: string[] }) {
  if (ids.length === 0) return
  // WHY: A scoped merge must not silently drop membership or vetoes from unloaded faces.
  const where = { userId, personId: { in: ids } }
  const assigned = await tx.aiPeopleFace.count({ where })
  const rejected = await tx.aiPeopleRejection.count({ where })
  if (assigned > 0 || rejected > 0) throw conflict()
  await tx.aiPerson.deleteMany({ where: { userId, id: { in: ids } } })
}

function rejectionData(userId: string, { faceId, personIds }: { faceId: string; personIds: Iterable<string> }) {
  return Array.from(personIds, (personId) => ({ userId, faceId, personId }))
}

async function saveRejections(tx: Tx, { userId, face, previous }: { userId: string; face: Face; previous: Face }) {
  const before = new Set(previous.rejected)
  const after = new Set(face.rejected)
  const removed = [...before].filter((id) => !after.has(id))
  const added = [...after].filter((id) => !before.has(id))
  if (removed.length > 0) await tx.aiPeopleRejection.deleteMany({
    where: { userId, faceId: face.id, personId: { in: removed } },
  })
  if (added.length > 0) await tx.aiPeopleRejection.createMany({
    data: rejectionData(userId, { faceId: face.id, personIds: added }),
  })
}

export async function save(
  tx: Tx,
  { userId, before, after }: { userId: string; before: Book; after: Book },
) {
  const delta = inverse(before, after)
  const people = new Map(Object.entries(after.people))
  const deleted: string[] = []
  for (const [id, previous] of Object.entries(delta.people)) {
    const person = people.get(id)
    if (!person) deleted.push(id)
    else if (person.id !== id) throw conflict()
    else if (previous === null) await tx.aiPerson.create({ data: { userId, id, ...personData(person) } })
    else await tx.aiPerson.update({ where: { userId, id }, data: personData(person) })
  }
  const faces = new Map(Object.entries(after.faces))
  for (const previous of Object.values(delta.faces)) {
    const face = faces.get(previous.id)
    if (!face || !sameSource(face, previous)) throw conflict()
    const { id, jobId, fileId, slot, space } = previous
    const changed = await tx.aiPeopleFace.updateMany({
      where: { userId, id, jobId, fileId, slot, space },
      data: faceDecision(face),
    })
    if (changed.count !== 1) throw conflict()
    await saveRejections(tx, { userId, face, previous })
  }
  await deletePeople(tx, { userId, ids: deleted })
  return delta
}
