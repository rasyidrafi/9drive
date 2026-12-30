import { apiFetch } from '@/lib/api'
import type { GalleryFile } from '@/lib/gallery'
import { acceptPeopleThumbnailListing, beginPeopleThumbnailListing } from '@/lib/people-thumbnail-listing'
import { acceptThumbnailListing, beginThumbnailListing } from '@/lib/thumbnail-listing-grants'
import { facesPath, peoplePath, root, type FacesPathOptions, type FaceView, type GroupingScope, type PeoplePathOptions } from './people-paths'
import { isCount, isId, isRecord, validPerson, validStatus, type Person, type Status } from './people-status-contract'

export { PEOPLE_PAGE_SIZE, clampOffset, faceThumbnailPath, facesPath, peoplePath, root, type FaceView, type PeopleMode } from './people-paths'
export type { Person, Status } from './people-status-contract'

export type Face = {
  id: string
  fileId: string
  profileId: string
  personId: string | null
  confirmed: boolean
  suggestion: Person | null
  alternative: Person | null
  skipped: boolean
  ignored?: boolean
  date: string
  slot: number
  fileIndex?: number
  timestampMs?: number | null
  frameCount?: number
}

export type Action =
  | { type: 'create'; ids: string[]; name?: string }
  | { type: 'confirm' | 'reject' | 'move'; ids: string[]; personId: string }
  | { type: 'ignore' | 'restore' | 'unassign' | 'resume'; ids: string[] }
  | { type: 'skip' | 'split'; ids: string[] }
  | { type: 'rename'; personId: string; name: string }
  | { type: 'hide'; personId: string; hidden: boolean }
  | { type: 'cover'; personId: string; faceId: string | null }
  | { type: 'merge' | 'separate'; personId: string; sourceId: string }
  | { type: 'link'; clusterId: string; identityId: string }
  | { type: 'unlink'; clusterId: string; revealHidden?: boolean }

export type PeopleProfile = {
  id: string; task: string; modelId: string; modelRevision: string; label: string; dimension: number
  peoplePolicy: string | null; video: boolean; approved: boolean; disposition: string; results: number; clusters: number
}

export type Run = (action: Action, questionRevision?: number) => Promise<boolean>

export type PeopleList = { items: Person[]; total: number; revision: number }
export type AlbumFile = GalleryFile & { mediaWidth?: number | null; mediaHeight?: number | null }
export type FaceList = { items: Face[]; total: number; revision: number; person: Person | null; files?: AlbumFile[]; frameTotal?: number }
export type LinkPreview = { revision: number; sourceFiles: number; targetFiles: number; overlap: number; uniqueFiles: number; conflict: boolean }
export type DetachedIdentity = { id: string; name: string | null; hidden: boolean }
export type DetachedIdentityPage = { revision: number; total: number; items: DetachedIdentity[] }

const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const HTTP_CONFLICT = 409

type FetchJson = <T>(path: string, options?: RequestInit) => Promise<T>

function validLinkPreview(value: unknown): value is LinkPreview {
  return isRecord(value) && typeof value.conflict === 'boolean' &&
    [value.revision, value.sourceFiles, value.targetFiles, value.overlap, value.uniqueFiles].every(isCount)
}

function validDetachedIdentity(value: unknown): value is DetachedIdentity {
  return isRecord(value) && isId(value.id) && (value.name === null || typeof value.name === 'string') && typeof value.hidden === 'boolean'
}

function validDetachedPage(value: unknown): value is DetachedIdentityPage {
  return isRecord(value) && isCount(value.revision) && isCount(value.total) && Array.isArray(value.items) && value.items.every(validDetachedIdentity)
}

function validFaceDecision(value: Record<string, unknown>): boolean {
  return typeof value.confirmed === 'boolean' && typeof value.skipped === 'boolean' &&
    [value.suggestion, value.alternative].every((person) => person === null ||
      (validPerson(person) && person.kind === 'cluster' && person.profileIds[0] === value.profileId))
}

function validFaceOptionalFields(value: Record<string, unknown>): boolean {
  return (value.fileIndex === undefined || isCount(value.fileIndex)) &&
    (value.timestampMs === undefined || value.timestampMs === null || isCount(value.timestampMs)) &&
    (value.frameCount === undefined || (isCount(value.frameCount) && value.frameCount >= 1)) &&
    (value.ignored === undefined || typeof value.ignored === 'boolean')
}

function validFace(value: unknown): value is Face {
  return (
    isRecord(value) &&
    isId(value.id) &&
    isId(value.fileId) &&
    isId(value.profileId) &&
    (value.personId === null || isId(value.personId)) &&
    validFaceDecision(value) &&
    typeof value.date === 'string' &&
    isCount(value.slot) && validFaceOptionalFields(value)
  )
}

function validProfile(value: unknown): value is PeopleProfile {
  return isRecord(value) &&
    [value.id, value.task, value.modelId, value.modelRevision, value.label, value.disposition].every(isId) &&
    [value.dimension, value.results, value.clusters].every(isCount) &&
    (value.peoplePolicy === null || isId(value.peoplePolicy)) &&
    typeof value.video === 'boolean' && typeof value.approved === 'boolean'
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

function validGalleryPosition(position: unknown): boolean {
  return position === undefined || position === null || (typeof position === 'number' && Number.isFinite(position))
}

function validGalleryDates(value: Record<string, unknown>): boolean {
  return (
    (value.sizeBytes === undefined || typeof value.sizeBytes === 'string') &&
    (value.capturedAt === undefined || value.capturedAt === null || typeof value.capturedAt === 'string') &&
    (value.galleryAt === undefined || typeof value.galleryAt === 'string')
  )
}

function validGalleryOptionalFields(value: Record<string, unknown>): boolean {
  return validGalleryDates(value) &&
    (value.compressed === undefined || typeof value.compressed === 'boolean') &&
    (value.starred === undefined || typeof value.starred === 'boolean') &&
    [value.thumbnailPositionX, value.thumbnailPositionY, value.mediaWidth, value.mediaHeight].every(validGalleryPosition)
}

function validGalleryFile(value: unknown): value is GalleryFile {
  return isRecord(value) && isId(value.id) && typeof value.name === 'string' && isId(value.mimeType) &&
    isId(value.thumbnailVersion) && typeof value.createdAt === 'string' && validGalleryOptionalFields(value)
}

function validAlbumFiles(files: unknown, items: Face[]): boolean {
  if (files === undefined) return true
  if (!Array.isArray(files) || !files.every(validGalleryFile)) return false
  const ids = [...new Set(items.map((face) => face.fileId))]
  return files.length === ids.length && files.every((file, index) => file.id === ids.at(index))
}

function validFaceList(value: unknown): value is FaceList {
  return (
    isRecord(value) &&
    Array.isArray(value.items) &&
    value.items.every(validFace) &&
    validAlbumFiles(value.files, value.items) &&
    isCount(value.total) &&
    (value.frameTotal === undefined || isCount(value.frameTotal)) &&
    isCount(value.revision) &&
    (value.person === null || validPerson(value.person))
  )
}

export function personLabel(person: Pick<Person, 'name'>): string {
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
  return isPeopleAccessDenied(error) || errorStatus(error) === HTTP_NOT_FOUND
}

export function isPeopleAccessDenied(error: unknown) {
  const status = errorStatus(error)
  return status === HTTP_UNAUTHORIZED || status === HTTP_FORBIDDEN
}

export function errorStatus(error: unknown): number | null {
  if (typeof error !== 'object' || error === null || !('status' in error)) return null
  return typeof error.status === 'number' ? error.status : null
}

type Revision = { revision: number }
type GroupingChange = Revision & GroupingScope
type PolicyChange = Revision & { enabled: boolean }
type ReadOptions = { signal?: AbortSignal }
type PeopleAction = Revision & { action: Action } & ReadOptions
type PeopleListOptions = PeoplePathOptions & ReadOptions
type FaceListOptions = FacesPathOptions & ReadOptions

type RevisionWrite =
  | { endpoint: 'policy'; payload: PolicyChange }
  | { endpoint: 'reset' | 'retry'; payload: GroupingChange }
  | { endpoint: 'actions'; payload: Omit<PeopleAction, 'signal'>; signal?: AbortSignal }

async function writeRevision(
  fetchJson: FetchJson,
  write: RevisionWrite,
): Promise<Revision> {
  const { endpoint, payload } = write
  const data = await fetchJson<unknown>(`${root}/${endpoint}`, {
    method: endpoint === 'policy' ? 'PUT' : 'POST',
    cache: 'no-store',
    ...('signal' in write && write.signal ? { signal: write.signal } : {}),
    body: JSON.stringify(payload),
  })
  const label = endpoint === 'actions' ? 'action' : endpoint
  if (!isRecord(data) || !isCount(data.revision))
    throw new Error(`Invalid people ${label} response`)
  return { revision: data.revision }
}

function personThumbnailIdentity(person: Person | null) {
  return person?.coverId == null ? [] : [{ id: person.coverId, ignored: false }]
}

function faceListingIdentities(data: FaceList, view: FaceView) {
  return [
    ...personThumbnailIdentity(data.person),
    ...data.items.flatMap(face => [
      { id: face.id, ignored: face.ignored ?? view === 'ignored' },
      ...personThumbnailIdentity(face.suggestion), ...personThumbnailIdentity(face.alternative),
    ]),
  ]
}

export function createPeopleApi({ fetchJson = apiFetch }: { fetchJson?: FetchJson } = {}) {
  return {
    async previewLink({ signal, ...selection }: Revision & ReadOptions & { clusterId: string; identityId: string }): Promise<LinkPreview> {
      const data = await fetchJson<unknown>(`${root}/link-preview`, {
        method: 'POST', signal, cache: 'no-store', body: JSON.stringify(selection),
      })
      if (!validLinkPreview(data)) throw new Error('Invalid People link preview')
      return data
    },
    async searchDetached({ signal, query, ...search }: ReadOptions & { query: string; offset: number; limit: number; revision?: number }): Promise<DetachedIdentityPage> {
      const data = await fetchJson<unknown>(`${root}/detached/search`, {
        method: 'POST', signal, cache: 'no-store', body: JSON.stringify({ ...search, 'q': query.trim() }),
      })
      if (!validDetachedPage(data)) throw new Error('Invalid saved people list')
      return data
    },
    async deleteDetached({ signal, ...selection }: Revision & ReadOptions & { identityId: string }): Promise<Revision> {
      const data = await fetchJson<unknown>(`${root}/detached/delete`, {
        method: 'POST', signal, cache: 'no-store', body: JSON.stringify(selection),
      })
      if (!isRecord(data) || !isCount(data.revision)) throw new Error('Invalid saved person deletion response')
      return { revision: data.revision }
    },
    async listProfiles({ signal }: ReadOptions = {}): Promise<PeopleProfile[]> {
      const data = await fetchJson<unknown>('/system/ai/profiles', { signal, cache: 'no-store' })
      if (!isRecord(data) || !Array.isArray(data.profiles) || !data.profiles.every(validProfile)) throw new Error('Invalid AI profiles')
      return data.profiles.filter(profile => profile.task === 'face.analysis')
    },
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
    reset(payload: GroupingChange): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'reset', payload })
    },
    retry(payload: GroupingChange): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'retry', payload })
    },
    postAction({ revision, action, signal }: PeopleAction): Promise<Revision> {
      return writeRevision(fetchJson, { endpoint: 'actions', payload: { revision, action }, signal })
    },
    async listPeople({ query, signal, ...options }: PeopleListOptions): Promise<PeopleList> {
      const search = query.trim()
      const ticket = beginPeopleThumbnailListing()
      const data = await fetchJson<unknown>(peoplePath({ ...options, query: search }), {
        signal,
        cache: 'no-store',
        ...(search ? { method: 'POST', body: JSON.stringify({ 'q': search }) } : {}),
      })
      if (!validPeopleList(data)) throw new Error('Invalid people list')
      if (!signal?.aborted) acceptPeopleThumbnailListing(ticket, { values: (data as PeopleList & { thumbnailGrants?: unknown }).thumbnailGrants,
        allowed: data.items.flatMap(personThumbnailIdentity) })
      return data
    },
    async listFaces({ signal, ...options }: FaceListOptions): Promise<FaceList> {
      const path = facesPath(options)
      const ticket = beginPeopleThumbnailListing()
      // WHY: Album file covers share the Gallery authorization and cache namespace.
      const fileTicket = options.view === 'person' || options.view === 'identity' ? beginThumbnailListing('/gallery') : undefined
      const data = await fetchJson<unknown>(path, { signal, cache: 'no-store' })
      if (!validFaceList(data)) throw new Error('Invalid face list')
      if (!signal?.aborted) {
        acceptPeopleThumbnailListing(ticket, { values: (data as FaceList & { thumbnailGrants?: unknown }).thumbnailGrants,
          allowed: faceListingIdentities(data, options.view) })
        acceptThumbnailListing(fileTicket, { files: data.files,
          thumbnailGrants: (data as FaceList & { fileThumbnailGrants?: unknown }).fileThumbnailGrants })
      }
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
