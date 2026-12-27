import type { GalleryFile } from './gallery'
import { GALLERY_FEED_FALLBACK_ERROR, hasCursor, type FetchMode } from './gallery-feed-request.ts'

export function galleryFeedErrorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : GALLERY_FEED_FALLBACK_ERROR
}

export function mergeGalleryPage(
  existing: readonly GalleryFile[],
  {
    incoming,
    mode,
    existingIds,
  }: {
    incoming: readonly (GalleryFile | null | undefined)[]
    mode: FetchMode
    existingIds?: ReadonlySet<string>
  },
): GalleryFile[] {
  /* WHY: An already deduped list with a complete ID index can be appended
   * without rescanning and rehashing every old ID. */
  if (mode === 'more' && existingIds) {
    const result = [...existing]
    collectNewFiles(incoming, { files: result, seenIds: new Set(), existingIds })
    return result
  }
  const seen = new Set<string>()
  const result: GalleryFile[] = []
  if (mode === 'more') collectNewFiles(existing, { files: result, seenIds: seen })
  collectNewFiles(incoming, { files: result, seenIds: seen })
  return result
}

export function collectNewFiles(
  incoming: readonly (GalleryFile | null | undefined)[],
  {
    files,
    seenIds,
    existingIds,
  }: { files: GalleryFile[]; seenIds: Set<string>; existingIds?: ReadonlySet<string> },
) {
  for (const file of incoming) {
    if (!file || seenIds.has(file.id) || existingIds?.has(file.id) === true) continue
    seenIds.add(file.id)
    files.push(file)
  }
}

export type GalleryMutation =
  | { fileIds: string[]; starred: boolean }
  | { fileIds: string[]; removedFromAlbum: string }
  | { fileIds: string[]; trashed: true }

// WHY: A bounded refresh may not reread the page containing an acknowledged edit.
export function applyGalleryMutation(
  files: GalleryFile[],
  { change, starredOnly }: { change: GalleryMutation; starredOnly: boolean },
) {
  const ids = new Set(change.fileIds)
  if ('starred' in change && (!starredOnly || change.starred)) {
    return {
      files: files.map((file) => (ids.has(file.id) ? { ...file, starred: change.starred } : file)),
      removedIds: [],
    }
  }
  return { files: files.filter((file) => !ids.has(file.id)), removedIds: ids }
}

export type GalleryFeedState = {
  files: GalleryFile[]
  nextCursor: string | null
  loading: boolean
  loadingMore: boolean
  error: string | null
}

export type GalleryFeedSnapshot = GalleryFeedState & { hasMore: boolean; paramsKey: string }

export function initialGalleryFeedState(): GalleryFeedState {
  return { files: [], nextCursor: null, loading: false, loadingMore: false, error: null }
}

export type GalleryFeedAction =
  | { type: 'start'; mode: FetchMode }
  | { type: 'success'; mode: FetchMode; files: readonly GalleryFile[]; nextCursor: string | null }
  | { type: 'commit'; files: GalleryFile[]; nextCursor: string | null }
  | { type: 'failure'; mode: FetchMode; error: string }

export function galleryFeedReducer(
  state: GalleryFeedState,
  action: GalleryFeedAction,
): GalleryFeedState {
  switch (action.type) {
    case 'start':
      if (action.mode === 'more') {
        if (!canLoadMore(state)) return state
        return { ...state, loadingMore: true, error: null }
      }
      return { ...state, loading: true, loadingMore: false, error: null }
    case 'success':
      return committedPage(
        mergeGalleryPage(state.files, { incoming: action.files, mode: action.mode }),
        action.nextCursor,
      )
    case 'commit':
      return committedPage(action.files, action.nextCursor)
    case 'failure':
      return {
        ...state,
        loading: action.mode === 'first' ? false : state.loading,
        loadingMore: action.mode === 'more' ? false : state.loadingMore,
        error: action.error,
      }
  }
}

function canLoadMore(state: GalleryFeedState): boolean {
  return !state.loading && !state.loadingMore && hasCursor(state.nextCursor)
}

export function isWaitingForPage(state: GalleryFeedState): boolean {
  return state.loading || state.loadingMore
}

function committedPage(files: GalleryFile[], nextCursor: string | null): GalleryFeedState {
  return { files, nextCursor, loading: false, loadingMore: false, error: null }
}
