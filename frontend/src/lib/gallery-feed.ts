import type { GalleryFile } from './gallery'
import { buildGalleryFeedPath, galleryFeedKey, GALLERY_FEED_DEBOUNCE_MS, hasCursor, normalizeGalleryFeedParams, sameNonQueryParams, type FetchMode, type GalleryFeedFetcher, type GalleryFeedParams } from './gallery-feed-request.ts'
import { scanGalleryPages, spliceRefreshedHead, type ScannedPage } from './gallery-feed-scan.ts'
import { applyGalleryMutation, galleryFeedErrorMessage, galleryFeedReducer, initialGalleryFeedState, isWaitingForPage, type GalleryFeedAction, type GalleryFeedSnapshot, type GalleryMutation } from './gallery-feed-state.ts'

export { buildGalleryFeedPath, galleryFeedKey, GALLERY_FEED_DEBOUNCE_MS, GALLERY_FEED_FALLBACK_ERROR, GALLERY_FEED_PAGE_SIZE, GALLERY_REFRESH_MAX_ITEMS, GALLERY_REFRESH_MAX_PAGES, GALLERY_UPLOAD_COMPLETED_EVENT, normalizeGalleryFeedParams, subscribeToUploadCompleted } from './gallery-feed-request.ts'
export type { GalleryFeedEventTarget, GalleryFeedFetcher, GalleryFeedKind, GalleryFeedOrder, GalleryFeedPage, GalleryFeedParams } from './gallery-feed-request.ts'
export { galleryFeedErrorMessage, galleryFeedReducer, initialGalleryFeedState, mergeGalleryPage } from './gallery-feed-state.ts'
export type { GalleryFeedAction, GalleryFeedSnapshot, GalleryFeedState, GalleryMutation } from './gallery-feed-state.ts'

export type GalleryFeedScheduler = {
  setTimeout: (fn: () => void, ms: number) => unknown
  clearTimeout: (handle: unknown) => void
}

const defaultScheduler: GalleryFeedScheduler = {
  setTimeout(fn, ms) { return globalThis.setTimeout(fn, ms) },
  clearTimeout(handle) { globalThis.clearTimeout(handle as number) },
}

export type CreateGalleryFeedControllerOptions = {
  fetchPage: GalleryFeedFetcher
  initialParams: GalleryFeedParams
  debounceMs?: number
  getTzOffset?: () => number
  scheduler?: GalleryFeedScheduler
}

/* DESIGN: Framework-agnostic feed loader: debounces `q`-only changes, aborts stale
 * requests (generation guard covers loaders that ignore `signal`), guards
 * duplicate `loadMore` calls, and preserves loaded items on error.
 */
class GalleryFeedSession {
  private readonly fetchPage: GalleryFeedFetcher
  private readonly debounceMs: number
  private readonly getTzOffset: () => number
  private readonly scheduler: GalleryFeedScheduler
  private state = initialGalleryFeedState()
  private snapshot: GalleryFeedSnapshot
  private readonly listeners = new Set<(next: GalleryFeedSnapshot) => void>()
  private latestParams: Required<GalleryFeedParams>
  private appliedParams: Required<GalleryFeedParams>
  private started = false
  private destroyed = false
  private debounceTimer: unknown = null
  private debouncePending = false
  private generation = 0
  private active: { mode: FetchMode; abort: AbortController; promise: Promise<void> } | null = null
  /* WHY: Maintain committed IDs incrementally on append instead of rebuilding the index. */
  private loadedIds = new Set<string>()
  private readonly tabs = new Map<string, { state: GalleryFeedSnapshot; ids: Set<string> }>()

  constructor(options: CreateGalleryFeedControllerOptions) {
    this.fetchPage = options.fetchPage
    this.debounceMs = options.debounceMs ?? GALLERY_FEED_DEBOUNCE_MS
    this.getTzOffset = options.getTzOffset ?? (() => new Date().getTimezoneOffset())
    this.scheduler = options.scheduler ?? defaultScheduler
    this.latestParams = normalizeGalleryFeedParams(options.initialParams)
    this.appliedParams = this.latestParams
    this.snapshot = { ...this.state, hasMore: false, paramsKey: galleryFeedKey(this.appliedParams) }
  }

  private emit() {
    this.snapshot = { ...this.state, hasMore: this.state.nextCursor !== null, paramsKey: galleryFeedKey(this.appliedParams) }
    this.listeners.forEach((listener) => listener(this.snapshot))
  }

  private dispatch(action: GalleryFeedAction) {
    this.state = galleryFeedReducer(this.state, action)
    this.emit()
  }

  private cancelDebounce() {
    if (this.debounceTimer !== null) this.scheduler.clearTimeout(this.debounceTimer)
    this.debounceTimer = null
    this.debouncePending = false
  }

  private abortInFlight() {
    this.generation++
    this.active?.abort.abort()
    this.active = null
  }

  private commitFetchedPage(page: ScannedPage, { mode, previousFiles, previousCursor }: {
    mode: FetchMode; previousFiles: GalleryFile[]; previousCursor: string | null
  }) {
    if (page.capped) {
      const files = spliceRefreshedHead(page, { previousFiles, loadedIds: this.loadedIds })
      this.dispatch({ type: 'commit', files, nextCursor: previousCursor })
    } else if (mode === 'more') {
      for (const id of page.seenIds) this.loadedIds.add(id)
      this.dispatch({ type: 'commit', files: this.state.files.concat(page.files), nextCursor: page.nextCursor })
    } else {
      this.loadedIds = page.seenIds
      this.dispatch({ type: 'commit', files: page.files, nextCursor: page.nextCursor })
    }
  }

  private runFetch(mode: FetchMode, { cursor = null, refresh = false }: { cursor?: string | null; refresh?: boolean } = {}): Promise<void> {
    this.abortInFlight()
    const gen = this.generation
    const abort = new AbortController()
    const params = this.appliedParams
    const previousFiles = this.state.files
    const previousCursor = this.state.nextCursor
    const refreshWindow = refresh && previousFiles.length > 0 ? { previousFiles, loadedIds: this.loadedIds, order: params.order } : undefined
    this.dispatch({ type: 'start', mode })
    // WHY: A duplicate loadMore rejected by the reducer must not fetch.
    if (mode === 'more' && !this.state.loadingMore) return Promise.resolve()
    const isCurrent = () => gen === this.generation && !this.destroyed && !abort.signal.aborted
    const fetchAndCommit = async () => {
      try {
        if (!isCurrent()) return
        const tzOffset = this.getTzOffset()
        const page = await scanGalleryPages(
          next => this.fetchPage(buildGalleryFeedPath(params, { cursor: next, tzOffset }), abort.signal),
          { cursor, mode, isCurrent, refresh: refreshWindow, existingIds: mode === 'more' ? this.loadedIds : undefined },
        )
        if (!page || !isCurrent()) return
        this.active = null
        this.commitFetchedPage(page, { mode, previousFiles, previousCursor })
      } catch (error) {
        if (!isCurrent()) return
        this.active = null
        this.dispatch({ type: 'failure', mode, error: galleryFeedErrorMessage(error) })
      }
    }
    const promise = fetchAndCommit()
    if (isCurrent() && isWaitingForPage(this.state)) this.active = { mode, abort, promise }
    return promise
  }

  private switchTab() {
    const previous = this.appliedParams
    const next = this.latestParams
    if (previous.order !== next.order || previous.albumId !== next.albumId || previous.q !== next.q) {
      this.tabs.clear()
    } else if (!isWaitingForPage(this.state) && this.state.error === null) {
      this.tabs.set(galleryFeedKey(previous), { state: this.snapshot, ids: this.loadedIds })
    }
    this.abortInFlight()
    this.appliedParams = next
    const cached = this.tabs.get(galleryFeedKey(next))
    this.tabs.delete(galleryFeedKey(next))
    this.state = cached?.state ?? initialGalleryFeedState()
    this.loadedIds = cached?.ids ?? new Set()
    return cached !== undefined
  }

  private applyLatestAndLoadFirst(): Promise<void> {
    this.cancelDebounce()
    if (galleryFeedKey(this.appliedParams) !== galleryFeedKey(this.latestParams) && this.switchTab()) {
      this.emit()
      return Promise.resolve()
    }
    return this.runFetch('first')
  }

  getState(): GalleryFeedSnapshot { return this.snapshot }

  subscribe(listener: (next: GalleryFeedSnapshot) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  start(): Promise<void> {
    this.destroyed = false
    if (this.started) return Promise.resolve()
    this.started = true
    this.appliedParams = this.latestParams
    return this.runFetch('first')
  }

  setParams(next: GalleryFeedParams): Promise<void> | undefined {
    this.latestParams = normalizeGalleryFeedParams(next)
    if (!this.started || this.destroyed) {
      this.appliedParams = this.latestParams
      return undefined
    }
    if (galleryFeedKey(this.latestParams) === galleryFeedKey(this.appliedParams)) {
      this.cancelDebounce()
      return undefined
    }
    if (!sameNonQueryParams(this.latestParams, this.appliedParams)) {
      return this.applyLatestAndLoadFirst()
    }
    // WHY: Collapse rapid query-only keystrokes into one fetch.
    this.cancelDebounce()
    this.debouncePending = true
    this.debounceTimer = this.scheduler.setTimeout(() => {
      this.debounceTimer = null
      this.debouncePending = false
      if (this.destroyed) return
      void this.applyLatestAndLoadFirst()
    }, this.debounceMs)
    return undefined
  }

  loadMore(): Promise<void> {
    if (!this.started || this.destroyed || this.active || !hasCursor(this.state.nextCursor)) return Promise.resolve()
    return this.runFetch('more', { cursor: this.state.nextCursor })
  }

  /* WHY: A bounded refresh cannot observe edits far below the first few
   * pages. Apply acknowledged edits to the suffix before refreshing. */
  reconcile(change: GalleryMutation): Promise<void> {
    this.tabs.clear()
    if (this.destroyed) return Promise.resolve()
    if (this.debouncePending) return this.applyLatestAndLoadFirst()
    if ('removedFromAlbum' in change && change.removedFromAlbum !== this.appliedParams.albumId) return Promise.resolve()
    this.abortInFlight()
    const { files, removedIds } = applyGalleryMutation(this.state.files, { change, starredOnly: this.appliedParams.starred })
    this.state = { ...this.state, files }
    for (const id of removedIds) this.loadedIds.delete(id)
    return this.runFetch('first', { refresh: true })
  }

  reload(): Promise<void> {
    this.tabs.clear()
    if (this.destroyed) return Promise.resolve()
    if (this.debouncePending) return this.applyLatestAndLoadFirst()
    this.cancelDebounce()
    // WHY: Coalesce duplicate triggers (e.g. upload event plus a caller handler).
    if (this.active?.mode === 'first') return this.active.promise
    this.started = true
    return this.runFetch('first', { refresh: true })
  }

  destroy() {
    this.tabs.clear()
    this.destroyed = true
    this.started = false
    this.cancelDebounce()
    this.abortInFlight()
    this.listeners.clear()
  }
}

export function createGalleryFeedController(options: CreateGalleryFeedControllerOptions) {
  const session = new GalleryFeedSession(options)
  return {
    getState: () => session.getState(),
    subscribe: (listener: (next: GalleryFeedSnapshot) => void) => session.subscribe(listener),
    start: () => session.start(),
    setParams: (params: GalleryFeedParams) => session.setParams(params),
    loadMore: () => session.loadMore(),
    reconcile: (change: GalleryMutation) => session.reconcile(change),
    reload: () => session.reload(),
    destroy: () => session.destroy(),
  }
}

export type GalleryFeedController = ReturnType<typeof createGalleryFeedController>
