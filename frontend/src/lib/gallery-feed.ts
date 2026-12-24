import type { GalleryFile } from './gallery'

export type GalleryFeedKind = 'all' | 'photo' | 'video'
export type GalleryFeedOrder = 'asc' | 'desc'

export interface GalleryFeedParams {
  kind: GalleryFeedKind
  order: GalleryFeedOrder
  q: string
  starred: boolean
  albumId?: string
}

export interface GalleryFeedPage {
  files: GalleryFile[]
  nextCursor: string | null
}

export const GALLERY_FEED_PAGE_SIZE = 60
/**
 * Refresh (`reload`, e.g. after one upload) never scans the whole loaded
 * depth: at most this many items / pages are fetched to rebuild the head.
 * At 60 items per page the item cap binds first (8 requests), however deep
 * the user has scrolled into a 100k+ library.
 */
export const GALLERY_REFRESH_MAX_ITEMS = GALLERY_FEED_PAGE_SIZE * 8
export const GALLERY_REFRESH_MAX_PAGES = 16
export const GALLERY_FEED_DEBOUNCE_MS = 300
export const GALLERY_UPLOAD_COMPLETED_EVENT = '9drive:upload-completed'
export const GALLERY_FEED_FALLBACK_ERROR = 'Could not load gallery.'

export function normalizeGalleryFeedParams(params: GalleryFeedParams): Required<GalleryFeedParams> {
  return {
    kind: params.kind === 'photo' || params.kind === 'video' ? params.kind : 'all',
    order: params.order === 'asc' ? 'asc' : 'desc',
    q: typeof params.q === 'string' ? params.q.trim() : '',
    starred: params.starred === true,
    albumId: typeof params.albumId === 'string' && params.albumId.trim() ? params.albumId.trim() : '',
  }
}

export function galleryFeedKey(params: GalleryFeedParams): string {
  const p = normalizeGalleryFeedParams(params)
  return JSON.stringify([p.kind, p.order, p.q, p.starred, p.albumId || null])
}

function sameNonQueryParams(a: GalleryFeedParams, b: GalleryFeedParams): boolean {
  const left = normalizeGalleryFeedParams(a)
  const right = normalizeGalleryFeedParams(b)
  return left.kind === right.kind && left.order === right.order
    && left.starred === right.starred && left.albumId === right.albumId
}

export function buildGalleryFeedPath(
  params: GalleryFeedParams,
  cursor?: string | null,
  tzOffset?: number,
): string {
  const p = normalizeGalleryFeedParams(params)
  const search = new URLSearchParams()
  search.set('limit', String(GALLERY_FEED_PAGE_SIZE))
  if (cursor) search.set('cursor', cursor)
  search.set('kind', p.kind)
  search.set('order', p.order)
  if (p.q) search.set('q', p.q)
  if (p.starred) search.set('starred', '1')
  if (p.albumId) search.set('albumId', p.albumId)
  const offset = tzOffset ?? new Date().getTimezoneOffset()
  if (Number.isFinite(offset)) search.set('tzOffset', String(Math.trunc(offset)))
  return `/gallery?${search}`
}

export function galleryFeedErrorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : GALLERY_FEED_FALLBACK_ERROR
}

export function mergeGalleryPage(
  existing: readonly GalleryFile[],
  incoming: readonly GalleryFile[],
  mode: 'first' | 'more',
  existingIds?: ReadonlySet<string>,
): GalleryFile[] {
  // Fast path for appending to a huge loaded list: the caller supplies the
  // id index of `existing`, so an incoming page is checked against that
  // index instead of rescanning and rehashing every old id on every page.
  // `existing` must already be deduped and `existingIds` must cover it.
  if (mode === 'more' && existingIds) {
    const result: GalleryFile[] = [...existing]
    const added = new Set<string>()
    for (const file of incoming) {
      if (!file || added.has(file.id) || existingIds.has(file.id)) continue
      added.add(file.id)
      result.push(file)
    }
    return result
  }
  const seen = new Set<string>()
  const result: GalleryFile[] = []
  const push = (file: GalleryFile) => {
    if (!file || seen.has(file.id)) return
    seen.add(file.id)
    result.push(file)
  }
  if (mode === 'more') existing.forEach(push)
  incoming.forEach(push)
  return result
}

export type GalleryMutation =
  | { fileIds: string[]; starred: boolean }
  | { fileIds: string[]; removedFromAlbum: string }
  | { fileIds: string[]; trashed: true }

export interface GalleryFeedState {
  files: GalleryFile[]
  nextCursor: string | null
  loading: boolean
  loadingMore: boolean
  error: string | null
}

export type GalleryFeedSnapshot = GalleryFeedState & { hasMore: boolean }

export function initialGalleryFeedState(): GalleryFeedState {
  return { files: [], nextCursor: null, loading: false, loadingMore: false, error: null }
}

export type GalleryFeedAction =
  | { type: 'start'; mode: 'first' | 'more' }
  | { type: 'success'; mode: 'first' | 'more'; files: readonly GalleryFile[]; nextCursor: string | null }
  // The controller has already merged/deduped `files` against its
  // incremental id index, so the reducer installs it as-is instead of
  // rescanning every loaded id to merge a single incoming page.
  | { type: 'commit'; files: GalleryFile[]; nextCursor: string | null }
  | { type: 'failure'; mode: 'first' | 'more'; error: string }

/** Pure transitions: failures always preserve already-loaded files and the cursor. */
export function galleryFeedReducer(state: GalleryFeedState, action: GalleryFeedAction): GalleryFeedState {
  switch (action.type) {
    case 'start':
      if (action.mode === 'more') {
        if (state.loading || state.loadingMore || !state.nextCursor) return state
        return { ...state, loadingMore: true, error: null }
      }
      return { ...state, loading: true, loadingMore: false, error: null }
    case 'success':
      return {
        files: mergeGalleryPage(state.files, action.files, action.mode),
        nextCursor: action.nextCursor,
        loading: false,
        loadingMore: false,
        error: null,
      }
    case 'commit':
      return {
        files: action.files,
        nextCursor: action.nextCursor,
        loading: false,
        loadingMore: false,
        error: null,
      }
    case 'failure':
      return {
        ...state,
        loading: action.mode === 'first' ? false : state.loading,
        loadingMore: action.mode === 'more' ? false : state.loadingMore,
        error: action.error,
      }
  }
}

export type GalleryFeedFetcher = (path: string, signal: AbortSignal) => Promise<GalleryFeedPage>

/** Compare the server's (galleryAt, UUID) boundary without reordering the feed. */
function isAtOrPastGalleryTail(file: GalleryFile, tail: GalleryFile, order: GalleryFeedOrder): boolean | undefined {
  const time = Date.parse(file.galleryAt ?? '')
  const tailTime = Date.parse(tail.galleryAt ?? '')
  if (!Number.isFinite(time) || !Number.isFinite(tailTime)) return undefined
  if (time !== tailTime) return order === 'asc' ? time > tailTime : time < tailTime
  return order === 'asc' ? file.id >= tail.id : file.id <= tail.id
}

export interface GalleryFeedScheduler {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultScheduler: GalleryFeedScheduler = {
  setTimeout(fn, ms) { return globalThis.setTimeout(fn, ms) },
  clearTimeout(handle) { globalThis.clearTimeout(handle as number) },
}

export interface GalleryFeedEventTarget {
  addEventListener: (type: string, listener: () => void) => void
  removeEventListener: (type: string, listener: () => void) => void
}

/** Wire a reload to `9drive:upload-completed`; returns the unsubscribe function. */
export function subscribeToUploadCompleted(
  onUploadCompleted: () => void,
  target: GalleryFeedEventTarget | undefined =
    typeof window !== 'undefined' ? window : undefined,
): () => void {
  if (!target) return () => {}
  target.addEventListener(GALLERY_UPLOAD_COMPLETED_EVENT, onUploadCompleted)
  return () => target.removeEventListener(GALLERY_UPLOAD_COMPLETED_EVENT, onUploadCompleted)
}

export interface CreateGalleryFeedControllerOptions {
  fetchPage: GalleryFeedFetcher
  initialParams: GalleryFeedParams
  debounceMs?: number
  getTzOffset?: () => number
  scheduler?: GalleryFeedScheduler
}

/**
 * Framework-agnostic feed loader: debounces `q`-only changes, aborts stale
 * requests (generation guard covers loaders that ignore `signal`), guards
 * duplicate `loadMore` calls, and preserves loaded items on error.
 */
export function createGalleryFeedController(options: CreateGalleryFeedControllerOptions) {
  const fetchPage = options.fetchPage
  const debounceMs = options.debounceMs ?? GALLERY_FEED_DEBOUNCE_MS
  const getTzOffset = options.getTzOffset ?? (() => new Date().getTimezoneOffset())
  const scheduler = options.scheduler ?? defaultScheduler

  let state = initialGalleryFeedState()
  let snapshot: GalleryFeedSnapshot = { ...state, hasMore: false }
  const listeners = new Set<(next: GalleryFeedSnapshot) => void>()

  let latestParams = normalizeGalleryFeedParams(options.initialParams)
  let appliedParams = latestParams
  let started = false
  let destroyed = false
  let debounceTimer: unknown = null
  let debouncePending = false
  let generation = 0
  let active: { mode: 'first' | 'more'; abort: AbortController; promise: Promise<void> } | null = null
  // Ids of the committed list, maintained incrementally (a loadMore commit
  // adds at most one page of ids) instead of rebuilding this set from the
  // whole loaded list for every incoming page. Reset whenever the list is
  // replaced wholesale (filter change).
  let loadedIds = new Set<string>()

  function emit() {
    snapshot = { ...state, hasMore: state.nextCursor !== null }
    listeners.forEach((listener) => listener(snapshot))
  }

  function dispatch(action: GalleryFeedAction) {
    state = galleryFeedReducer(state, action)
    emit()
  }

  function cancelDebounce() {
    if (debounceTimer !== null) scheduler.clearTimeout(debounceTimer)
    debounceTimer = null
    debouncePending = false
  }

  function abortInFlight() {
    generation++
    active?.abort.abort()
    active = null
  }

  function runFetch(mode: 'first' | 'more', cursor: string | null, refresh = false): Promise<void> {
    abortInFlight()
    const gen = generation
    const abort = new AbortController()
    const params = appliedParams
    const previousFiles = refresh ? state.files : []
    const previousCursor = state.nextCursor
    const depth = previousFiles.length
    const tail = previousFiles.at(-1)
    // Bound the lookahead if many items are inserted or moved ahead of the old tail.
    const scanLimit = depth + Math.max(depth, GALLERY_FEED_PAGE_SIZE)
    // Refresh of a deep list (100k+ items loaded) must not refetch the whole
    // depth on every upload: cap the fresh-head scan, then splice it onto
    // the preserved remainder below.
    const boundedRefresh = refresh && depth > 0 && scanLimit > GALLERY_REFRESH_MAX_ITEMS
    dispatch({ type: 'start', mode })
    // A `start` rejected by the reducer (duplicate loadMore) must not fetch.
    if (mode === 'more' && !state.loadingMore) return Promise.resolve()
    const isCurrent = () => gen === generation && !destroyed && !abort.signal.aborted
    const promise = (async () => {
      try {
        if (!isCurrent()) return
        const tzOffset = getTzOffset()
        const files: GalleryFile[] = []
        const seenIds = new Set<string>()
        const seenCursors = new Set<string>()
        let nextCursor: string | null
        let spliced: { files: GalleryFile[]; rejoinAt: number } | null = null
        let pagesFetched = 0
        for (;;) {
          const page = await fetchPage(buildGalleryFeedPath(params, cursor, tzOffset), abort.signal)
          if (!isCurrent()) return
          if (!page || !Array.isArray(page.files)) throw new Error(GALLERY_FEED_FALLBACK_ERROR)
          pagesFetched++
          nextCursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : null
          const priorLength = files.length
          for (const file of page.files) {
            if (!file || seenIds.has(file.id)) continue
            seenIds.add(file.id)
            files.push(file)
          }
          if (mode === 'more' && nextCursor === cursor) nextCursor = null
          if (!tail || !nextCursor) break
          if (seenCursors.has(nextCursor) || files.length === priorLength) {
            throw new Error(GALLERY_FEED_FALLBACK_ERROR)
          }
          // A matching count alone can miss the old tail after new items shift it
          // into the next page. Use the sort key even if the old tail was removed.
          // The id check reads the controller-wide index maintained at commit
          // time, never a set rebuilt by rescanning the old list here.
          if (files.length >= depth) {
            const last = files[files.length - 1]
            const reachedTail = isAtOrPastGalleryTail(last, tail, params.order)
              ?? (seenIds.has(tail.id) || !loadedIds.has(last.id))
            if (reachedTail) break
          }
          if (files.length >= scanLimit && !boundedRefresh) throw new Error(GALLERY_FEED_FALLBACK_ERROR)
          if (boundedRefresh && (files.length >= GALLERY_REFRESH_MAX_ITEMS || pagesFetched >= GALLERY_REFRESH_MAX_PAGES)) {
            // Cap reached: splice the fresh head onto the preserved suffix
            // at the last id both lists share, keeping the old cursor (and
            // therefore scroll depth and selection) intact. If the fresh
            // head never rejoined the loaded list, its order cannot be
            // trusted — fail and preserve the old list, as before.
            let rejoinId: string | undefined
            for (let i = files.length - 1; i >= 0; i--) {
              if (loadedIds.has(files[i].id)) { rejoinId = files[i].id; break }
            }
            const at = rejoinId === undefined ? -1 : previousFiles.findIndex((file) => file.id === rejoinId)
            if (at < 0) throw new Error(GALLERY_FEED_FALLBACK_ERROR)
            const suffix: GalleryFile[] = []
            for (let i = at + 1; i < previousFiles.length; i++) {
              if (!seenIds.has(previousFiles[i].id)) suffix.push(previousFiles[i])
            }
            spliced = { files: [...files, ...suffix], rejoinAt: at }
            break
          }
          seenCursors.add(nextCursor)
          cursor = nextCursor
        }
        if (!isCurrent()) return
        active = null
        if (spliced) {
          // Ids at/before the rejoin point that the fresh head no longer
          // returns were deleted (or moved out of the window): drop them
          // from the index. Suffix ids and fresh ids stay indexed.
          for (let i = 0; i <= spliced.rejoinAt; i++) {
            const id = previousFiles[i].id
            if (!seenIds.has(id)) loadedIds.delete(id)
          }
          for (const file of files) loadedIds.add(file.id)
          dispatch({ type: 'commit', files: spliced.files, nextCursor: previousCursor })
        } else if (mode === 'more') {
          // Append against the maintained index: no rescan of loaded ids.
          const merged = mergeGalleryPage(state.files, files, 'more', loadedIds)
          for (const file of files) loadedIds.add(file.id)
          dispatch({ type: 'commit', files: merged, nextCursor })
        } else {
          loadedIds = new Set(files.map((file) => file.id))
          dispatch({ type: 'commit', files: [...files], nextCursor })
        }
      } catch (error) {
        if (!isCurrent()) return
        active = null
        dispatch({ type: 'failure', mode, error: galleryFeedErrorMessage(error) })
      }
    })()
    if (isCurrent() && (state.loading || state.loadingMore)) active = { mode, abort, promise }
    return promise
  }

  function applyLatestAndLoadFirst(): Promise<void> {
    cancelDebounce()
    // A cursor belongs to one filter set, even when the new first page fails.
    if (galleryFeedKey(appliedParams) !== galleryFeedKey(latestParams)) {
      state = initialGalleryFeedState()
      loadedIds = new Set()
    }
    appliedParams = latestParams
    return runFetch('first', null)
  }

  return {
    getState: (): GalleryFeedSnapshot => snapshot,

    subscribe(listener: (next: GalleryFeedSnapshot) => void): () => void {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    start(): Promise<void> {
      destroyed = false
      if (started) return Promise.resolve()
      started = true
      appliedParams = latestParams
      return runFetch('first', null)
    },

    setParams(next: GalleryFeedParams): Promise<void> | undefined {
      latestParams = normalizeGalleryFeedParams(next)
      if (!started || destroyed) {
        appliedParams = latestParams
        return undefined
      }
      if (galleryFeedKey(latestParams) === galleryFeedKey(appliedParams)) {
        cancelDebounce()
        return undefined
      }
      if (!sameNonQueryParams(latestParams, appliedParams)) {
        return applyLatestAndLoadFirst()
      }
      // Only `q` changed: debounce, collapsing rapid keystrokes into one fetch.
      cancelDebounce()
      debouncePending = true
      debounceTimer = scheduler.setTimeout(() => {
        debounceTimer = null
        debouncePending = false
        if (destroyed) return
        void applyLatestAndLoadFirst()
      }, debounceMs)
      return undefined
    },

    loadMore(): Promise<void> {
      if (!started || destroyed || active || !state.nextCursor) return Promise.resolve()
      return runFetch('more', state.nextCursor)
    },

    // A bounded refresh cannot observe edits far below the first few pages.
    // Apply acknowledged local edits to that suffix before refreshing the head.
    reconcile(change: GalleryMutation): Promise<void> {
      if (destroyed) return Promise.resolve()
      if (debouncePending) return applyLatestAndLoadFirst()
      if ('removedFromAlbum' in change && change.removedFromAlbum !== appliedParams.albumId) return Promise.resolve()
      abortInFlight()
      const ids = new Set(change.fileIds)
      if ('starred' in change && (!appliedParams.starred || change.starred)) {
        state = { ...state, files: state.files.map(file => ids.has(file.id) ? { ...file, starred: change.starred } : file) }
      } else {
        state = { ...state, files: state.files.filter(file => !ids.has(file.id)) }
        ids.forEach(id => loadedIds.delete(id))
      }
      return runFetch('first', null, true)
    },

    reload(): Promise<void> {
      if (destroyed) return Promise.resolve()
      if (debouncePending) return applyLatestAndLoadFirst()
      cancelDebounce()
      // Coalesce duplicate triggers (e.g. upload event plus a caller handler).
      if (active?.mode === 'first') return active.promise
      started = true
      return runFetch('first', null, true)
    },

    destroy() {
      destroyed = true
      started = false
      cancelDebounce()
      abortInFlight()
      listeners.clear()
    },
  }
}

export type GalleryFeedController = ReturnType<typeof createGalleryFeedController>
