import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Prisma, type AiPeopleFace } from '@prisma/client'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { eligibleResultSql } from './media-task-policy-sql.js'
import type { PeopleConfig } from './people/config.js'
import type { ScopeKey } from './people/scope-work.js'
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
  status: string
  deletedAt: Date | null
  date: Date
  saved: Date | null
  available: number
  ready: number
}

type Scope = ScopeKey & { resultIds?: string[] }

function loadSources(tx: Tx, { userId, profileId, resultIds, collection }: Scope & { collection?: string }) {
  const scope = resultIds === undefined ? Prisma.empty : Prisma.sql`AND r.id IN (${Prisma.join(resultIds)})`
  return tx.$queryRaw<SourceRow[]>`
    SELECT r.id, r.file_id AS fileId, r.completed_at AS version,
      f.status, f.deleted_at AS deletedAt, f.gallery_at AS date, s.version AS saved,
      IF(s.available=TRUE,1,0) AS available,
      IF(s.available=TRUE AND p.disposition='available' AND p.retain_index=TRUE AND e.state='indexed'
        AND e.source_updated_at=r.completed_at AND e.collection=${collection ?? null},1,0) AS ready
    FROM ai_results r JOIN files f ON f.id=r.file_id AND r.user_id=f.user_id
    JOIN ai_owner_profiles p ON p.user_id=r.user_id AND p.profile_id=r.profile_id AND p.disposition<>'erasing'
    LEFT JOIN ai_people_sources s ON s.result_id=r.id AND s.user_id=r.user_id AND s.profile_id=r.profile_id AND s.file_id=r.file_id
    LEFT JOIN ai_vector_entries e ON e.result_id=r.id AND e.user_id=r.user_id AND e.profile_id=r.profile_id
    WHERE r.user_id=${userId} AND r.profile_id=${profileId} AND r.task='face.analysis' AND ${eligibleResultSql()} ${scope}
    ORDER BY r.id`
}

type SourceInventory = Omit<Inventory, 'book' | 'ignored'> & {
  ignored: Set<string>
  sources: Map<string, { live: boolean; available: boolean; ready: boolean }>
}

function recordCurrentSource(data: SourceInventory, { row, live }: { row: SourceRow; live: boolean }) {
  if (live) data.dates.set(row.fileId, row.date)
  data.sources.set(row.id, { live, available: !!Number(row.available), ready: !!Number(row.ready) })
}

function recordSource(data: SourceInventory, { row, matchConfigured }: { row: SourceRow; matchConfigured: boolean }) {
  const live = row.status === 'active' && !row.deletedAt
  if (!row.saved || row.saved.getTime() !== row.version.getTime()) {
    if (row.saved) data.stale.push(row.id)
    if (live && matchConfigured) data.need.push(row.id)
    return
  }
  recordCurrentSource(data, { row, live })
}

export type Inventory = {
  book: Book
  active: Set<string>
  ignored?: Set<string>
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

function inventoryFaces(data: SourceInventory, rows: (AiPeopleFace & { rejections: { clusterId: string }[] })[]) {
  const faces: Face[] = []
  for (const row of rows) {
    const source = data.sources.get(row.resultId)
    if (!source) continue
    if (source.live && source.available) {
      if (row.ignored) data.ignored.add(row.id)
      else data.active.add(row.id)
    }
    if (source.live && source.ready && !row.ignored && row.sampleIndex === -1) data.indexed.add(row.id)
    faces.push(readFace(row))
  }
  return faces
}

function inventoryPeople(tx: Tx, { userId, profileId, resultIds, faces }: Scope & { resultIds?: string[]; faces: Face[] }) {
  const ids = resultIds === undefined ? undefined : relevantPeople(faces)
  if (ids?.length === 0) return []
  return tx.aiCluster.findMany({
    where: { userId, profileId, id: ids === undefined ? undefined : { in: ids } },
    orderBy: { id: 'asc' },
    include: { identity: true },
  })
}

export async function inventory(
  tx: Tx,
  { userId, profileId, config, resultIds }: Scope & { config: PeopleConfig },
): Promise<Inventory> {
  const data: SourceInventory = {
    sources: new Map(),
    active: new Set(),
    ignored: new Set(),
    dates: new Map(),
    need: [],
    stale: [],
    indexed: new Set(),
  }
  const { sources, ...result } = data
  if (resultIds?.length === 0) return { ...result, book: { people: {}, faces: {} } }
  const collection = config.spaces.find((space) => space.profileId === profileId)?.collection
  for (const row of await loadSources(tx, { userId, profileId, resultIds, collection }))
    recordSource(data, { row, matchConfigured: collection !== undefined })
  const rows = await tx.aiPeopleFace.findMany({
    where: { userId, profileId, resultId: resultIds === undefined ? undefined : { in: resultIds } },
    orderBy: [{ resultId: 'asc' }, { slot: 'asc' }],
    include: { rejections: { orderBy: { clusterId: 'asc' }, select: { clusterId: true } } },
  })
  const faces = inventoryFaces(data, rows)
  const people = await inventoryPeople(tx, { userId, profileId, resultIds, faces })
  return {
    ...result,
    book: {
      people: Object.fromEntries(people.map((person) => [person.id, readPerson(person)])),
      faces: Object.fromEntries(faces.map((face) => [face.id, face])),
    },
  }
}

type SourceInsert = ScopeKey & { resultId: string; version: Date; faces: Face[] }

function lockSources(tx: Tx, rows: SourceInsert[]) {
  const ids = rows.map(({ userId, profileId, resultId }) => Prisma.sql`(r.user_id=${userId} AND r.profile_id=${profileId} AND r.id=${resultId})`)
  return tx.$queryRaw<(Pick<SourceRow, 'id' | 'fileId' | 'version'> & ScopeKey)[]>`
    SELECT r.id, r.user_id AS userId, r.profile_id AS profileId, r.file_id AS fileId, r.completed_at AS version
    FROM ai_results r JOIN files f ON f.id=r.file_id AND f.user_id=r.user_id
    WHERE (${Prisma.join(ids, ' OR ')}) AND r.task='face.analysis'
      AND f.status='active' AND f.deleted_at IS NULL AND ${eligibleResultSql()}
    FOR SHARE`
}

export async function insertSources(tx: Tx, rows: SourceInsert[]) {
  if (rows.length === 0) return
  const current = new Map((await lockSources(tx, rows)).map((row) => [row.id, row]))
  const sources = rows.map(({ userId, resultId, version, profileId, faces }) => {
    const result = current.get(resultId)
    if (!result || result.userId !== userId || result.profileId !== profileId || result.version.getTime() !== version.getTime()) throw conflict()
    const { fileId } = result
    if (faces.some((face) => face.resultId !== resultId || face.fileId !== fileId || face.space !== profileId))
      throw conflict()
    return { userId, profileId, resultId, fileId, version }
  })
  await tx.aiPeopleSource.createMany({ data: sources })
  const faces = rows.flatMap((row) => row.faces.map((face) => faceData(row.userId, face)))
  if (faces.length > 0) await tx.aiPeopleFace.createMany({ data: faces })
  const rejections = rows.flatMap(({ userId, profileId, faces: sourceFaces }) => sourceFaces.flatMap((face) =>
    rejectionData({ userId, profileId }, { faceId: face.id, personIds: new Set(face.rejected) }),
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
    face.resultId === current.resultId &&
    face.fileId === current.fileId &&
    face.slot === current.slot &&
    face.space === current.space &&
    face.quality === current.quality &&
    face.evidenceKey === current.evidenceKey &&
    isDeepStrictEqual(face.frames, current.frames)
  )
}

async function deletePeople(tx: Tx, { userId, profileId, ids }: ScopeKey & { ids: string[] }) {
  if (ids.length === 0) return
  // WHY: A scoped merge must not silently drop membership or vetoes from unloaded faces.
  const values = { in: ids }
  const referenced = await tx.aiPeopleFace.count({ where: { userId, profileId,
    OR: [{ clusterId: values }, { suggestion: values }, { alternative: values }] } })
  const rejected = await tx.aiPeopleRejection.count({ where: { userId, profileId, clusterId: values } })
  if (referenced > 0 || rejected > 0) throw conflict()
  await tx.aiCluster.deleteMany({ where: { userId, profileId, id: { in: ids } } })
}

function rejectionData({ userId, profileId }: ScopeKey, { faceId, personIds }: { faceId: string; personIds: Iterable<string> }) {
  return Array.from(personIds, (clusterId) => ({ userId, profileId, faceId, clusterId }))
}

async function saveRejections(tx: Tx, { userId, profileId, face, previous }: ScopeKey & { face: Face; previous: Face }) {
  const before = new Set(previous.rejected)
  const after = new Set(face.rejected)
  const removed = [...before].filter((id) => !after.has(id))
  const added = [...after].filter((id) => !before.has(id))
  if (removed.length > 0) await tx.aiPeopleRejection.deleteMany({
    where: { userId, profileId, faceId: face.id, clusterId: { in: removed } },
  })
  if (added.length > 0) await tx.aiPeopleRejection.createMany({
    data: rejectionData({ userId, profileId }, { faceId: face.id, personIds: added }),
  })
}

export type DormantRejectionChange = { before: Face; after: Face }

function sameFaceExceptRejections(left: Face, right: Face) {
  const { rejected: _left, ...leftDecision } = left
  const { rejected: _right, ...rightDecision } = right
  return isDeepStrictEqual(leftDecision, rightDecision)
}

function validDormantRejectionChange(current: Face, { before, after }: DormantRejectionChange) {
  return current.ignored === true && before.ignored === true && after.ignored === true &&
    sameSource(before, current) && isDeepStrictEqual(current, before) && sameSource(before, after) &&
    sameFaceExceptRejections(before, after)
}

export async function saveDormantRejections(tx: Tx, { userId, profileId, changes }: ScopeKey & {
  changes: DormantRejectionChange[]
}) {
  if (!changes.length) return
  const ids = changes.map(change => change.before.id)
  if (new Set(ids).size !== ids.length) throw conflict()
  const rows = await tx.aiPeopleFace.findMany({
    where: { userId, profileId, id: { in: ids } },
    include: { rejections: { orderBy: { clusterId: 'asc' }, select: { clusterId: true } } },
  })
  const current = new Map(rows.map(row => [row.id, readFace(row)]))
  if (current.size !== changes.length) throw conflict()
  for (const change of changes) {
    const face = current.get(change.before.id)
    if (face === undefined || !validDormantRejectionChange(face, change)) throw conflict()
    await saveRejections(tx, { userId, profileId, face: change.after, previous: change.before })
  }
}

async function saveFace(tx: Tx, { userId, profileId, face, previous, people }: ScopeKey & {
  face: Face | undefined; previous: Face; people: ReadonlyMap<string, Person>
}) {
  if (!face || previous.space !== profileId || !sameSource(face, previous)) throw conflict()
  if ([face.suggestion, face.alternative].some(target => target != null &&
    target !== previous.suggestion && target !== previous.alternative && !people.has(target))) throw conflict()
  const { id, resultId, fileId, slot } = previous
  const changed = await tx.aiPeopleFace.updateMany({
    where: { userId, profileId, id, resultId, fileId, slot },
    data: faceDecision(face),
  })
  if (changed.count !== 1) throw conflict()
  await saveRejections(tx, { userId, profileId, face, previous })
}

export async function save(
  tx: Tx,
  { userId, profileId, before, after }: ScopeKey & { before: Book; after: Book },
) {
  const delta = inverse(before, after)
  const people = new Map(Object.entries(after.people))
  const deleted: string[] = []
  for (const [id, previous] of Object.entries(delta.people)) {
    const person = people.get(id)
    if (!person) deleted.push(id)
    else if (person.id !== id || person.separated?.some(other => !previous?.separated?.includes(other) && !people.has(other)))
      throw conflict()
    else if (previous === null) await tx.aiCluster.create({ data: { userId, profileId, id, ...personData(person) } })
    else await tx.aiCluster.update({ where: { userId, profileId, id }, data: personData(person) })
  }
  const faces = new Map(Object.entries(after.faces))
  for (const previous of Object.values(delta.faces)) {
    await saveFace(tx, { userId, profileId, face: faces.get(previous.id), previous, people })
  }
  await deletePeople(tx, { userId, profileId, ids: deleted })
  return delta
}
