export const PEOPLE_PAGE_SIZE = 40
export const root = '/system/ai/people'

export type FaceView = 'review' | 'unassigned' | 'ignored' | 'person' | 'identity'
export type PeopleMode = 'unified' | 'byProfile'

type Paging = { offset: number; limit?: number; revision?: number }
type ProfileFilter = { profileId?: string }
export type PeoplePathOptions = Paging & ProfileFilter & { hidden: boolean; query: string; mode?: PeopleMode }
export type FacesPathOptions = Paging & ProfileFilter & { view: FaceView; personId: string | null; frames?: boolean }
export type GroupingScope = { scope: 'all' } | { scope: 'profile'; profileId: string }

function pageParams({ offset, limit = PEOPLE_PAGE_SIZE, revision }: Paging) {
  return {
    offset: String(Math.max(0, Math.floor(offset))),
    limit: String(Math.max(1, Math.floor(limit))),
    ...(revision === undefined ? {} : { revision: String(revision) }),
  }
}

export function peoplePath({ hidden, query, mode = 'unified', profileId, ...paging }: PeoplePathOptions): string {
  if (mode === 'byProfile' && (profileId === undefined || profileId === '')) throw new Error('A profile is required to list model groups')
  const params = new URLSearchParams({
    hidden: hidden ? '1' : '0',
    ...pageParams(paging),
  })
  params.set('mode', mode)
  if (profileId !== undefined && profileId !== '') params.set('profileId', profileId)
  return `${root}/people${query.trim() ? '/search' : ''}?${params}`
}

function validateFrames(view: FaceView, frames: boolean | undefined) {
  if (frames !== undefined && typeof frames !== 'boolean') throw new Error('Invalid frames option')
  if (frames && view !== 'person' && view !== 'identity') throw new Error('Frames require an album')
}

export function facesPath({ view, personId, profileId, frames, ...paging }: FacesPathOptions): string {
  validateFrames(view, frames)
  const params = new URLSearchParams({ view, ...pageParams(paging) })
  if (view === 'person' || view === 'identity') {
    if (typeof personId !== 'string' || personId === '')
      throw new Error('A person is required to list their faces')
    params.set('personId', personId)
  }
  if (profileId !== undefined && profileId !== '') params.set('profileId', profileId)
  if (frames) params.set('frames', '1')
  return `${root}/faces?${params}`
}

export function faceThumbnailPath({ id, frameIndex, ignored }: { id: string; frameIndex?: number; ignored?: boolean }): string {
  const params = new URLSearchParams()
  if (frameIndex !== undefined) params.set('frame', String(frameIndex))
  if (ignored === true) params.set('ignored', '1')
  const query = params.toString()
  return `${root}/faces/${encodeURIComponent(id)}/thumbnail${query === '' ? '' : `?${query}`}`
}

export function clampOffset({
  total,
  offset,
  limit = PEOPLE_PAGE_SIZE,
}: Paging & { total: number }): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  const page = Math.max(1, Math.floor(limit) || PEOPLE_PAGE_SIZE)
  const last = Math.floor((total - 1) / page) * page
  const value = Math.max(0, Math.floor(offset) || 0)
  return Math.min(value, last)
}
