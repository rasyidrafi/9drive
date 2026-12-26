import { apiFetch } from '@/lib/api'
import { facesPath, peoplePath, root, type FacesPathOptions, type PeoplePathOptions } from './people-paths'

export { PEOPLE_PAGE_SIZE, clampOffset, faceThumbnailPath, facesPath, peoplePath, root, type FaceView } from './people-paths'

export type Person = {
  id: string
  name: string | null
  hidden: boolean
  coverId: string | null
  photoCount: number
  manualCover: boolean
}

export type Face = {
  id: string
  fileId: string
  personId: string | null
  confirmed: boolean
  suggestion: Person | null
  date: string
  slot: number
}

export type Status = {
  enabled: boolean
  indexing: boolean
  revision: number
  pending: number
  failed: number
  processed: number
  review: number
  lastSyncAt: string | null
  calibrated: boolean
  healthy: boolean
  canUndo: boolean
}

export type Action =
  | { type: 'create'; ids: string[]; name?: string }
  | { type: 'confirm' | 'reject' | 'move'; ids: string[]; personId: string }
  | { type: 'skip' | 'split'; ids: string[] }
  | { type: 'rename'; personId: string; name: string }
  | { type: 'hide'; personId: string; hidden: boolean }
  | { type: 'cover'; personId: string; faceId: string | null }
  | { type: 'merge'; personId: string; sourceId: string }
  | { type: 'undo' }

export type Run = (action: Action) => Promise<boolean>

export type PeopleList = { items: Person[]; total: number; revision: number }
export type FaceList = { items: Face[]; total: number; revision: number; person: Person | null }

const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const HTTP_CONFLICT = 409

type FetchJson = <T>(path: string, options?: RequestInit) => Promise<T>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

function validPerson(value: unknown): value is Person {
  return (
    isRecord(value) &&
    isId(value.id) &&
    (value.name === null || typeof value.name === 'string') &&
    typeof value.hidden === 'boolean' &&
    (value.coverId === null || isId(value.coverId)) &&
    isCount(value.photoCount) &&
    typeof value.manualCover === 'boolean'
  )
}

function validFace(value: unknown): value is Face {
  return (
    isRecord(value) &&
    isId(value.id) &&
    isId(value.fileId) &&
    (value.personId === null || isId(value.personId)) &&
    typeof value.confirmed === 'boolean' &&
    (value.suggestion === null || validPerson(value.suggestion)) &&
    typeof value.date === 'string' &&
    isCount(value.slot)
  )
}

function validPeopleList(value: unknown): value is PeopleList {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(validPerson) &&
    isCount(value.total) &&
    isCount(value.revision)
  )
}

function validFaceList(value: unknown): value is FaceList {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(validFace) &&
    isCount(value.total) &&
    isCount(value.revision) &&
    (value.person === null || validPerson(value.person))
  )
}

function validStatus(value: unknown): value is Status {
  return (
    isRecord(value) &&
    [value.enabled, value.indexing, value.calibrated, value.healthy, value.canUndo].every(
      (flag) => typeof flag === 'boolean',
    ) &&
    [value.revision, value.pending, value.failed, value.processed, value.review].every(isCount) &&
    (value.lastSyncAt === null ||
      (typeof value.lastSyncAt === 'string' && Number.isFinite(Date.parse(value.lastSyncAt))))
  )
}

export function personLabel(person: Person): string {
  const name = person.name?.trim()
  return name === undefined || name === '' ? 'Unnamed person' : name
}

const faceDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

export function faceDateLabel(date: string): string | null {
  if (typeof date !== 'string' || !date.trim()) return null
  const parsed = new Date(date)
  return Number.isNaN(parsed.getTime()) ? null : faceDateFormat.format(parsed)
}

export function groupFacesByFile(faces: readonly Face[]): { fileId: string; faces: Face[] }[] {
  const groups: { fileId: string; faces: Face[] }[] = []
  const byFile = new Map<string, { fileId: string; faces: Face[] }>()
  for (const face of faces) {
    let group = byFile.get(face.fileId)
    if (!group) {
      group = { fileId: face.fileId, faces: [] }
      byFile.set(face.fileId, group)
      groups.push(group)
    }
    group.faces.push(face)
  }
  return groups
}

export function uniqueFileIds(faces: readonly Face[]): string[] {
  return groupFacesByFile(faces).map((group) => group.fileId)
}

export function toggleFaceSelection(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected)
  if (next.delete(id)) return next
  next.add(id)
  return next
}

export function pruneFaceSelection(
  selected: ReadonlySet<string>,
  faces: readonly Pick<Face, 'id'>[],
): Set<string> {
  const loaded = new Set(faces.map((face) => face.id))
  return new Set([...selected].filter((id) => loaded.has(id)))
}

export function selectedFaces(faces: readonly Face[], selected: ReadonlySet<string>): Face[] {
  return faces.filter((face) => selected.has(face.id))
}

export function isStaleError(error: unknown): boolean {
  return errorStatus(error) === HTTP_CONFLICT
}

export function isPeopleUnavailable(error: unknown) {
  const status = errorStatus(error)
  return status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN || status === HTTP_NOT_FOUND
}

export function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) return null
  return typeof error.status === 'number' ? error.status : null
}

type Revision = { revision: number }
type PolicyChange = Revision & { enabled: boolean }
type PeopleAction = Revision & { action: Action }
type ReadOptions = { signal?: AbortSignal }
type PeopleListOptions = PeoplePathOptions & ReadOptions
type FaceListOptions = FacesPathOptions & ReadOptions

type RevisionWrite =
  | { endpoint: 'policy'; payload: PolicyChange }
  | { endpoint: 'reset' | 'retry'; payload: Revision }
  | { endpoint: 'actions'; payload: PeopleAction }

async function writeRevision(
  fetchJson: FetchJson,
  { endpoint, payload }: RevisionWrite,
): Promise<Revision> {
  const data = await fetchJson<unknown>(`${root}/${endpoint}`, {
    method: endpoint === 'policy' ? 'PUT' : 'POST',
    cache: 'no-store',
    body: JSON.stringify(payload),
  })
  const label = endpoint === 'actions' ? 'action' : endpoint
  if (!isRecord(data) || !isCount(data.revision))
    throw new Error(`Invalid people ${label} response`)
  return { revision: data.revision }
}

export function createPeopleApi({ fetchJson = apiFetch }: { fetchJson?: FetchJson } = {}) {
  return {
    getAvailability({ signal }: ReadOptions): Promise<unknown> {
      return fetchJson<unknown>(`${root}/availability`, { signal, cache: 'no-store' })
    },
    async getStatus({ signal }: ReadOptions = {}): Promise<Status> {
      const data = await fetchJson<unknown>(`${root}/status`, { signal, cache: 'no-store' })
      if (!validStatus(data)) throw new Error('Invalid people status')
      return data
    },
    setPolicy({ enabled, revision }: PolicyChange): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'policy', payload: { enabled, revision } })
    },
    reset({ revision }: Revision): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'reset', payload: { revision } })
    },
    retry({ revision }: Revision): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'retry', payload: { revision } })
    },
    postAction({ revision, action }: PeopleAction): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'actions', payload: { revision, action } })
    },
    async listPeople({ hidden, query, offset, signal, limit }: PeopleListOptions): Promise<PeopleList> {
      const search = query.trim()
      const data = await fetchJson<unknown>(peoplePath({ hidden, query: search, offset, limit }), {
        signal,
        cache: 'no-store',
        ...(search ? { method: 'POST', body: JSON.stringify({ 'q': search }) } : {}),
      })
      if (!validPeopleList(data)) throw new Error('Invalid people list')
      return data
    },
    async listFaces({ view, personId, offset, signal, limit }: FaceListOptions): Promise<FaceList> {
      const path = facesPath({ view, personId, offset, limit })
      const data = await fetchJson<unknown>(path, { signal, cache: 'no-store' })
      if (!validFaceList(data)) throw new Error('Invalid face list')
      return data
    },
  }
}

export const peopleApi = createPeopleApi()

export function listPeople(options: PeopleListOptions): Promise<PeopleList> {
  return peopleApi.listPeople(options)
}

export function listFaces(options: FaceListOptions): Promise<FaceList> {
  return peopleApi.listFaces(options)
}

export function getPeopleStatus(options?: ReadOptions): Promise<Status> {
  return peopleApi.getStatus(options)
}

export function postPeopleAction(options: PeopleAction): Promise<Revision> {
  return peopleApi.postAction(options)
}
