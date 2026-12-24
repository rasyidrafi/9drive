import { apiFetch } from '@/lib/api'

/** One private face group. Ids are opaque; names are owner-supplied labels, never identity keys. */
export type Person = {
  id: string
  name: string | null
  hidden: boolean
  coverId: string | null
  photoCount: number
  manualCover: boolean
}

/** One face observation in one file, as returned by the people face lists. */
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

/** Exact action union accepted by POST /system/ai/people/actions (backend people types). */
export type Action =
  | { type: 'create'; ids: string[]; name?: string }
  | { type: 'confirm' | 'reject' | 'move'; ids: string[]; personId: string }
  | { type: 'skip' | 'split'; ids: string[] }
  | { type: 'rename'; personId: string; name: string }
  | { type: 'hide'; personId: string; hidden: boolean }
  | { type: 'cover'; personId: string; faceId: string | null }
  | { type: 'merge'; personId: string; sourceId: string }
  | { type: 'undo' }

/** Runs one action against the current revision. Resolves true on success, false when the caller should show a retry. */
export type Run = (action: Action) => Promise<boolean>

export type FaceView = 'review' | 'unassigned' | 'person'

export type PeopleList = { items: Person[]; total: number; revision: number }
export type FaceList = { items: Face[]; total: number; revision: number; person: Person | null }

export const PEOPLE_PAGE_SIZE = 40
export const root = '/system/ai/people'

type FetchJson = <T>(path: string, options?: RequestInit) => Promise<T>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function validPerson(value: unknown): value is Person {
  return isRecord(value) && typeof value.id === 'string' && value.id !== '' &&
    (value.name === null || typeof value.name === 'string') &&
    typeof value.hidden === 'boolean' &&
    (value.coverId === null || (typeof value.coverId === 'string' && value.coverId !== '')) &&
    isCount(value.photoCount) && typeof value.manualCover === 'boolean'
}

function validFace(value: unknown): value is Face {
  return isRecord(value) && typeof value.id === 'string' && value.id !== '' &&
    typeof value.fileId === 'string' && value.fileId !== '' &&
    (value.personId === null || (typeof value.personId === 'string' && value.personId !== '')) &&
    typeof value.confirmed === 'boolean' &&
    (value.suggestion === null || validPerson(value.suggestion)) &&
    typeof value.date === 'string' &&
    isCount(value.slot)
}

function validPeopleList(value: unknown): value is PeopleList {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(validPerson) &&
    isCount(value.total) && isCount(value.revision)
}

function validFaceList(value: unknown): value is FaceList {
  return isRecord(value) && Array.isArray(value.items) && value.items.every(validFace) &&
    isCount(value.total) && isCount(value.revision) &&
    (value.person === null || validPerson(value.person))
}

function validStatus(value: unknown): value is Status {
  return isRecord(value) &&
    typeof value.enabled === 'boolean' && typeof value.indexing === 'boolean' &&
    isCount(value.revision) && isCount(value.pending) && isCount(value.failed) &&
    isCount(value.processed) && isCount(value.review) &&
    (value.lastSyncAt === null || (typeof value.lastSyncAt === 'string' && Number.isFinite(Date.parse(value.lastSyncAt)))) &&
    typeof value.calibrated === 'boolean' && typeof value.healthy === 'boolean' &&
    typeof value.canUndo === 'boolean'
}

export function peoplePath(hidden: boolean, q: string, offset: number, limit = PEOPLE_PAGE_SIZE): string {
  const params = new URLSearchParams({
    hidden: hidden ? '1' : '0',
    offset: String(Math.max(0, Math.floor(offset))),
    limit: String(Math.max(1, Math.floor(limit))),
  })
  return `${root}/people${q.trim() ? '/search' : ''}?${params}`
}

export function facesPath(view: FaceView, personId: string | null, offset: number, limit = PEOPLE_PAGE_SIZE): string {
  const params = new URLSearchParams({
    view,
    offset: String(Math.max(0, Math.floor(offset))),
    limit: String(Math.max(1, Math.floor(limit))),
  })
  if (view === 'person') {
    if (!personId) throw new Error('A person is required to list their faces')
    params.set('personId', personId)
  }
  return `${root}/faces?${params}`
}

export function faceThumbnailPath(id: string): string {
  return `${root}/faces/${encodeURIComponent(id)}/thumbnail`
}

/** Owner-supplied name, or a neutral label for unnamed groups. Never invents an identity. */
export function personLabel(person: Person): string {
  const name = person.name?.trim()
  return name ? name : 'Unnamed person'
}

const faceDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' })

/** Local capture/add date label for a face's file, or null when the server sent no usable date. */
export function faceDateLabel(date: string): string | null {
  if (typeof date !== 'string' || !date.trim()) return null
  const parsed = new Date(date)
  return Number.isNaN(parsed.getTime()) ? null : faceDateFormat.format(parsed)
}

/** Faces grouped by file in first-seen order; a person timeline shows one entry per photo. */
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

/** Unique file ids in first-seen order, for timeline paging and the existing viewer. */
export function uniqueFileIds(faces: readonly Face[]): string[] {
  return groupFacesByFile(faces).map((group) => group.fileId)
}

/** Toggles one face in a selection set without mutating the input. */
export function toggleFaceSelection(selected: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(selected)
  if (next.delete(id)) return next
  next.add(id)
  return next
}

/** Drops selected face ids that are no longer among the loaded faces. */
export function pruneFaceSelection(selected: ReadonlySet<string>, faces: readonly Pick<Face, 'id'>[]): Set<string> {
  const loaded = new Set(faces.map((face) => face.id))
  return new Set([...selected].filter((id) => loaded.has(id)))
}

/** Selected faces in list order, ready to hand to FaceControls. */
export function selectedFaces(faces: readonly Face[], selected: ReadonlySet<string>): Face[] {
  return faces.filter((face) => selected.has(face.id))
}

/** Clamps a page offset back into range after totals shrink (for example after a correction). */
export function clampOffset(total: number, offset: number, limit = PEOPLE_PAGE_SIZE): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  const page = Math.max(1, Math.floor(limit) || PEOPLE_PAGE_SIZE)
  const last = Math.floor((total - 1) / page) * page
  const value = Math.max(0, Math.floor(offset) || 0)
  return Math.min(value, last)
}

/** True when the server rejected a write because the caller's revision is stale. */
export function isStaleError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 409
}

export function errorStatus(error: unknown): number | null {
  return typeof error === 'object' && error !== null && 'status' in error &&
    typeof (error as { status?: unknown }).status === 'number'
    ? (error as { status: number }).status
    : null
}

export function createPeopleApi(fetchJson: FetchJson = apiFetch) {
  return {
    async getStatus(signal?: AbortSignal): Promise<Status> {
      const data = await fetchJson<unknown>(`${root}/status`, { signal, cache: 'no-store' })
      if (!validStatus(data)) throw new Error('Invalid people status')
      return data
    },
    async setPolicy(enabled: boolean, revision: number): Promise<{ revision: number }> {
      const data = await fetchJson<{ revision: unknown }>(`${root}/policy`, {
        method: 'PUT', cache: 'no-store', body: JSON.stringify({ enabled, revision }),
      })
      if (!isRecord(data) || !isCount(data.revision)) throw new Error('Invalid people policy response')
      return { revision: data.revision }
    },
    async reset(revision: number): Promise<{ revision: number }> {
      const data = await fetchJson<{ revision: unknown }>(`${root}/reset`, {
        method: 'POST', cache: 'no-store', body: JSON.stringify({ revision }),
      })
      if (!isRecord(data) || !isCount(data.revision)) throw new Error('Invalid people reset response')
      return { revision: data.revision }
    },
    async retry(revision: number): Promise<{ revision: number }> {
      const data = await fetchJson<{ revision: unknown }>(`${root}/retry`, {
        method: 'POST', cache: 'no-store', body: JSON.stringify({ revision }),
      })
      if (!isRecord(data) || !isCount(data.revision)) throw new Error('Invalid people retry response')
      return { revision: data.revision }
    },
    async postAction(revision: number, action: Action): Promise<{ revision: number }> {
      const data = await fetchJson<{ revision: unknown }>(`${root}/actions`, {
        method: 'POST', cache: 'no-store', body: JSON.stringify({ revision, action }),
      })
      if (!isRecord(data) || !isCount(data.revision)) throw new Error('Invalid people action response')
      return { revision: data.revision }
    },
    async listPeople(hidden: boolean, q: string, offset: number, signal?: AbortSignal, limit = PEOPLE_PAGE_SIZE): Promise<PeopleList> {
      const data = await fetchJson<unknown>(peoplePath(hidden, q, offset, limit), {
        signal, cache: 'no-store', ...(q.trim() ? { method: 'POST', body: JSON.stringify({ q: q.trim() }) } : {}),
      })
      if (!validPeopleList(data)) throw new Error('Invalid people list')
      return data
    },
    async listFaces(view: FaceView, personId: string | null, offset: number, signal?: AbortSignal, limit = PEOPLE_PAGE_SIZE): Promise<FaceList> {
      const data = await fetchJson<unknown>(facesPath(view, personId, offset, limit), { signal, cache: 'no-store' })
      if (!validFaceList(data)) throw new Error('Invalid face list')
      return data
    },
  }
}

export const peopleApi = createPeopleApi()

/** Visible (or hidden, when `hidden`) people matching `q`, one page from `offset`. */
export function listPeople(hidden: boolean, q: string, offset: number, signal?: AbortSignal): Promise<PeopleList> {
  return peopleApi.listPeople(hidden, q, offset, signal)
}

export function listFaces(view: FaceView, personId: string | null, offset: number, signal?: AbortSignal): Promise<FaceList> {
  return peopleApi.listFaces(view, personId, offset, signal)
}

export function getPeopleStatus(signal?: AbortSignal): Promise<Status> {
  return peopleApi.getStatus(signal)
}

export function postPeopleAction(revision: number, action: Action): Promise<{ revision: number }> {
  return peopleApi.postAction(revision, action)
}
