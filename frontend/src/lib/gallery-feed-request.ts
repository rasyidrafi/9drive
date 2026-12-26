import type { GalleryFile } from './gallery'

export type GalleryFeedKind = 'all' | 'photo' | 'video'
export type GalleryFeedOrder = 'asc' | 'desc' | 'name' | 'name-desc' | 'largest' | 'smallest'
export type FetchMode = 'first' | 'more'

export type GalleryFeedParams = {
  kind: GalleryFeedKind
  order: GalleryFeedOrder
  q: string
  starred: boolean
  albumId?: string
}

export type GalleryFeedPage = {
  files: GalleryFile[]
  nextCursor: string | null
}

export const GALLERY_FEED_PAGE_SIZE = 60
const REFRESH_WINDOW_PAGES = 8
/* DESIGN: Refresh rebuilds a bounded head instead of scanning the whole loaded
 * depth. With 60-item pages, the item cap binds after eight requests even in
 * a 100k+ library. */
export const GALLERY_REFRESH_MAX_ITEMS = GALLERY_FEED_PAGE_SIZE * REFRESH_WINDOW_PAGES
export const GALLERY_REFRESH_MAX_PAGES = 16
export const GALLERY_FEED_DEBOUNCE_MS = 300
export const GALLERY_UPLOAD_COMPLETED_EVENT = '9drive:upload-completed'
export const GALLERY_FEED_FALLBACK_ERROR = 'Could not load gallery.'

export function normalizeGalleryFeedParams(params: GalleryFeedParams): Required<GalleryFeedParams> {
  return {
    kind: params.kind === 'photo' || params.kind === 'video' ? params.kind : 'all',
    order: ['asc', 'name', 'name-desc', 'largest', 'smallest'].includes(params.order) ? params.order : 'desc',
    'q': typeof params.q === 'string' ? params.q.trim() : '',
    starred: params.starred === true,
    albumId: typeof params.albumId === 'string' ? params.albumId.trim() : '',
  }
}

export function galleryFeedKey(params: GalleryFeedParams): string {
  const { kind, order, q: query, starred, albumId } = normalizeGalleryFeedParams(params)
  return JSON.stringify([kind, order, query, starred, albumId || null])
}

export function sameNonQueryParams(left: Required<GalleryFeedParams>, right: Required<GalleryFeedParams>): boolean {
  return left.kind === right.kind && left.order === right.order
    && left.starred === right.starred && left.albumId === right.albumId
}

export function buildGalleryFeedPath(
  params: GalleryFeedParams,
  { cursor, tzOffset }: { cursor?: string | null; tzOffset?: number } = {},
): string {
  const { kind, order, q: query, starred, albumId } = normalizeGalleryFeedParams(params)
  const search = new URLSearchParams()
  search.set('limit', String(GALLERY_FEED_PAGE_SIZE))
  if (hasCursor(cursor)) search.set('cursor', cursor)
  search.set('kind', kind)
  search.set('order', order)
  if (query) search.set('q', query)
  if (starred) search.set('starred', '1')
  if (albumId) search.set('albumId', albumId)
  const offset = tzOffset ?? new Date().getTimezoneOffset()
  if (Number.isFinite(offset)) search.set('tzOffset', String(Math.trunc(offset)))
  return `/gallery?${search}`
}

export function hasCursor(cursor: string | null | undefined): cursor is string {
  return typeof cursor === 'string' && cursor.length > 0
}

export type GalleryFeedFetcher = (path: string, signal: AbortSignal) => Promise<GalleryFeedPage>

export type GalleryFeedEventTarget = {
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
}

export function subscribeToUploadCompleted(
  onUploadCompleted: () => void,
  target: GalleryFeedEventTarget | undefined =
    typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!target) return () => undefined
  target.addEventListener(GALLERY_UPLOAD_COMPLETED_EVENT, onUploadCompleted)
  return () => target.removeEventListener(GALLERY_UPLOAD_COMPLETED_EVENT, onUploadCompleted)
}
