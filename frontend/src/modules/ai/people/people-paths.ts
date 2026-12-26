export const PEOPLE_PAGE_SIZE = 40
export const root = '/system/ai/people'

export type FaceView = 'review' | 'unassigned' | 'person'

type Paging = { offset: number; limit?: number }
export type PeoplePathOptions = Paging & { hidden: boolean; query: string }
export type FacesPathOptions = Paging & { view: FaceView; personId: string | null }

function pageParams({ offset, limit = PEOPLE_PAGE_SIZE }: Paging) {
  return {
    offset: String(Math.max(0, Math.floor(offset))),
    limit: String(Math.max(1, Math.floor(limit))),
  }
}

export function peoplePath({ hidden, query, offset, limit }: PeoplePathOptions): string {
  const params = new URLSearchParams({
    hidden: hidden ? '1' : '0',
    ...pageParams({ offset, limit }),
  })
  return `${root}/people${query.trim() ? '/search' : ''}?${params}`
}

export function facesPath({ view, personId, offset, limit }: FacesPathOptions): string {
  const params = new URLSearchParams({ view, ...pageParams({ offset, limit }) })
  if (view === 'person') {
    if (typeof personId !== 'string' || personId === '')
      throw new Error('A person is required to list their faces')
    params.set('personId', personId)
  }
  return `${root}/faces?${params}`
}

export function faceThumbnailPath({ id }: { id: string }): string {
  return `${root}/faces/${encodeURIComponent(id)}/thumbnail`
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
