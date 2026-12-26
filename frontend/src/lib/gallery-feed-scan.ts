import type { GalleryFile } from './gallery'
import {
  GALLERY_FEED_FALLBACK_ERROR,
  GALLERY_FEED_PAGE_SIZE,
  GALLERY_REFRESH_MAX_ITEMS,
  GALLERY_REFRESH_MAX_PAGES,
  hasCursor,
  type FetchMode,
  type GalleryFeedOrder,
  type GalleryFeedPage,
} from './gallery-feed-request.ts'
import { collectNewFiles } from './gallery-feed-state.ts'

// WHY: Compare the server's (galleryAt, UUID) boundary without reordering the feed.
function isAtOrPastGalleryTail({
  file,
  tail,
  order,
}: {
  file: GalleryFile
  tail: GalleryFile
  order: GalleryFeedOrder
}): boolean | undefined {
  if (order !== 'asc' && order !== 'desc') return undefined
  const time = Date.parse(file.galleryAt ?? '')
  const tailTime = Date.parse(tail.galleryAt ?? '')
  if (!Number.isFinite(time) || !Number.isFinite(tailTime)) return undefined
  if (time !== tailTime) return order === 'asc' ? time > tailTime : time < tailTime
  return order === 'asc' ? file.id >= tail.id : file.id <= tail.id
}

type RefreshWindow = {
  previousFiles: GalleryFile[]
  loadedIds: ReadonlySet<string>
  order: GalleryFeedOrder
}
export type ScannedPage = {
  files: GalleryFile[]
  seenIds: Set<string>
  nextCursor: string | null
  capped: boolean
}

function refreshDecision(
  { previousFiles, loadedIds, order }: RefreshWindow,
  { files, seenIds, pages }: { files: GalleryFile[]; seenIds: Set<string>; pages: number },
): 'continue' | 'complete' | 'capped' {
  const tail = previousFiles.at(-1)
  const last = files.at(-1)
  if (!tail || !last) return 'complete'
  const depth = previousFiles.length
  // WHY: Insertions can move the previous tail onto a later page even after reaching the old count.
  if (
    files.length >= depth &&
    (isAtOrPastGalleryTail({ file: last, tail, order }) ??
      (seenIds.has(tail.id) || !loadedIds.has(last.id)))
  )
    return 'complete'
  return refreshLimit({ depth, items: files.length, pages })
}

function refreshLimit({
  depth,
  items,
  pages,
}: {
  depth: number
  items: number
  pages: number
}): 'continue' | 'capped' {
  const scanLimit = depth + Math.max(depth, GALLERY_FEED_PAGE_SIZE)
  if (scanLimit <= GALLERY_REFRESH_MAX_ITEMS) {
    if (items >= scanLimit) throw new Error(GALLERY_FEED_FALLBACK_ERROR)
  } else if (items >= GALLERY_REFRESH_MAX_ITEMS || pages >= GALLERY_REFRESH_MAX_PAGES) {
    return 'capped'
  }
  return 'continue'
}

function readPage(
  page: GalleryFeedPage | null | undefined,
  { mode, cursor }: { mode: FetchMode; cursor: string | null },
) {
  if (!page || !Array.isArray(page.files)) throw new Error(GALLERY_FEED_FALLBACK_ERROR)
  const next = page.nextCursor
  const repeatsAppendCursor = mode === 'more' && next === cursor
  return { files: page.files, nextCursor: hasCursor(next) && !repeatsAppendCursor ? next : null }
}

export async function scanGalleryPages(
  request: (cursor: string | null) => Promise<GalleryFeedPage | null | undefined>,
  {
    cursor,
    mode,
    isCurrent,
    refresh,
    existingIds,
  }: {
    cursor: string | null
    mode: FetchMode
    isCurrent: () => boolean
    refresh?: RefreshWindow
    existingIds?: ReadonlySet<string>
  },
): Promise<ScannedPage | undefined> {
  if (!isCurrent()) return undefined
  const files: GalleryFile[] = []
  const seenIds = new Set<string>()
  const seenCursors = new Set<string>()
  let pages = 0
  for (;;) {
    const response = await request(cursor)
    if (!isCurrent()) return undefined
    const page = readPage(response, { mode, cursor })
    pages++
    const priorLength = files.length
    collectNewFiles(page.files, { files, seenIds, existingIds })
    const { nextCursor } = page
    if (!refresh || nextCursor === null) return { files, seenIds, nextCursor, capped: false }
    if (seenCursors.has(nextCursor) || files.length === priorLength)
      throw new Error(GALLERY_FEED_FALLBACK_ERROR)
    const decision = refreshDecision(refresh, { files, seenIds, pages })
    if (decision !== 'continue')
      return { files, seenIds, nextCursor, capped: decision === 'capped' }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
}

export function spliceRefreshedHead(
  { files, seenIds }: ScannedPage,
  {
    previousFiles,
    loadedIds,
  }: {
    previousFiles: GalleryFile[]
    loadedIds: Set<string>
  },
): GalleryFile[] {
  // WHY: Keep the old cursor and suffix only when the bounded scan rejoins the loaded list.
  const rejoin = files.findLast((file) => loadedIds.has(file.id))
  if (!rejoin) throw new Error(GALLERY_FEED_FALLBACK_ERROR)
  const result = [...files]
  let inSuffix = false
  for (const file of previousFiles) {
    if (file.id === rejoin.id) inSuffix = true
    if (seenIds.has(file.id)) continue
    if (inSuffix) result.push(file)
    else loadedIds.delete(file.id)
  }
  for (const id of seenIds) loadedIds.add(id)
  return result
}
