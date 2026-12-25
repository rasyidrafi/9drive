export type GalleryFile = {
  thumbnailVersion: string
  /** Normalized thumbnail focal point (0-1); older payloads omit it. */
  thumbnailPositionX?: number | null
  thumbnailPositionY?: number | null
  id: string
  name: string
  mimeType: string
  createdAt: string
  capturedAt?: string | null
  galleryAt?: string
  starred?: boolean
}

export type GalleryFilter = 'All' | 'Photos' | 'Videos'

/** The gallery may select at most this many loaded items at once. */
export const GALLERY_SELECTION_LIMIT = 100

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' })

function validDate(value: string | null | undefined): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

/** Local calendar day (YYYY-MM-DD) for a date, in the viewer's time zone. */
export function localDayKey(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

export type GalleryDateSource = 'captured' | 'added' | 'gallery' | 'unknown'

export interface GalleryDateInfo {
  /** Effective gallery date, or null when no usable date is known. */
  date: Date | null
  /** Effective time in ms, NaN when unknown. */
  time: number
  day: string
  label: string
  source: GalleryDateSource
}

/**
 * Effective gallery date: the server's `galleryAt` sort key wins, then
 * `capturedAt`, then `createdAt`. Invalid or missing values fall through to
 * the next candidate instead of producing an invalid day.
 */
export function galleryDateInfo(file: Pick<GalleryFile, 'capturedAt' | 'createdAt' | 'galleryAt'>): GalleryDateInfo {
  const gallery = validDate(file.galleryAt)
  const captured = validDate(file.capturedAt)
  const added = validDate(file.createdAt)
  const date = gallery ?? captured ?? added
  if (!date) return { date: null, time: NaN, day: 'unknown-date', label: 'Unknown date', source: 'unknown' }
  let source: GalleryDateSource
  if (gallery) {
    // A gallery date that matches a capture (or addition) time came from it.
    source = captured?.getTime() === gallery.getTime() ? 'captured'
      : added?.getTime() === gallery.getTime() ? 'added'
        : 'gallery'
  } else {
    source = captured ? 'captured' : 'added'
  }
  return { date, time: date.getTime(), day: localDayKey(date), label: dayFormat.format(date), source }
}

/** ISO string of the effective gallery date, or null when unknown. */
export function galleryDateValue(file: Pick<GalleryFile, 'capturedAt' | 'createdAt' | 'galleryAt'>): string | null {
  return galleryDateInfo(file).date?.toISOString() ?? null
}

export interface GalleryItem {
  file: GalleryFile
  day: string
  label: string
  time: number
  video: boolean
  starred: boolean
  dateSource: GalleryDateSource
  search: string
}

function toGalleryItem(file: GalleryFile): GalleryItem | null {
  if (!/^(image|video)\//i.test(file.mimeType)) return null
  const info = galleryDateInfo(file)
  return {
    file,
    day: info.day,
    label: info.label,
    time: info.time,
    video: /^video\//i.test(file.mimeType),
    starred: file.starred === true,
    dateSource: info.source,
    search: `${file.name} ${info.day} ${info.label}`.toLocaleLowerCase(),
  }
}

export interface GalleryDayGroup {
  day: string
  label: string
  items: GalleryItem[]
}

/**
 * Groups server-ordered files by local gallery day without reordering them.
 * The server owns the (galleryAt, id) ordering and cursor pagination, so
 * day groups appear in first-seen order and items keep their input order
 * within a day — ties are never reshuffled client-side. Non-media files are
 * dropped defensively; the feed should already exclude them.
 */
export function groupGallery(files: readonly GalleryFile[]): GalleryDayGroup[] {
  const groups: GalleryDayGroup[] = []
  const byDay = new Map<string, GalleryDayGroup>()
  for (const file of files) {
    const item = toGalleryItem(file)
    if (!item) continue
    let group = byDay.get(item.day)
    if (!group) {
      group = { day: item.day, label: item.label, items: [] }
      byDay.set(item.day, group)
      groups.push(group)
    }
    group.items.push(item)
  }
  return groups
}

export type GalleryItems = GalleryItem[]

/**
 * Flat, grouped items in group order. Retained for callers that worked with
 * the old index shape; new code should use {@link groupGallery} and keep the
 * feed's order untouched.
 */
export function indexGallery(files: GalleryFile[]): GalleryItems {
  return groupGallery(files).flatMap((group) => group.items)
}

export function flattenGalleryGroups(groups: readonly GalleryDayGroup[]): GalleryItem[] {
  return groups.flatMap((group) => group.items)
}

/**
 * Legacy local filter, kept for compatibility. The gallery page itself lets
 * the server filter. Ordering here is a stable sort by effective time, so
 * equal-time items always keep their incoming (server) order.
 */
export function filterGallery(items: GalleryItems, kind: GalleryFilter, query: string, oldest: boolean) {
  const term = query.trim().toLocaleLowerCase()
  const matches = items.filter(item => (kind === 'All' || item.video === (kind === 'Videos')) && item.search.includes(term))
  return matches
    .map((item, index) => ({ item, index }))
    .sort((a, b) => {
      const aTime = a.item.time
      const bTime = b.item.time
      const aUnknown = Number.isNaN(aTime)
      const bUnknown = Number.isNaN(bTime)
      if (aUnknown || bUnknown) return aUnknown && bUnknown ? a.index - b.index : aUnknown ? 1 : -1
      if (aTime !== bTime) return oldest ? aTime - bTime : bTime - aTime
      return a.index - b.index
    })
    .map(({ item }) => item)
}

// Uploads and sync can reorder the timeline while a preview is open.
export function selectedGalleryIndex(items: GalleryItems, id: string | null) {
  return id === null ? -1 : items.findIndex(item => item.file.id === id)
}

/** Toggles one id, refusing to grow the selection past `limit`. */
export function toggleGallerySelection(selected: ReadonlySet<string>, id: string, limit = GALLERY_SELECTION_LIMIT): Set<string> {
  const next = new Set(selected)
  if (next.delete(id)) return next
  if (next.size < limit) next.add(id)
  return next
}

/**
 * Adds every loaded item between anchor and target (inclusive, in feed
 * order) until the selection limit is reached. Already-selected items are
 * kept; nothing is ever deselected by a range selection.
 */
export function selectGalleryRange(
  files: readonly Pick<GalleryFile, 'id'>[],
  selected: ReadonlySet<string>,
  anchorId: string,
  targetId: string,
  limit = GALLERY_SELECTION_LIMIT,
): Set<string> {
  const next = new Set(selected)
  const anchor = files.findIndex(file => file.id === anchorId)
  const target = files.findIndex(file => file.id === targetId)
  if (anchor < 0 || target < 0) return next
  const [from, to] = anchor <= target ? [anchor, target] : [target, anchor]
  for (let index = from; index <= to; index++) {
    if (next.size >= limit) break
    next.add(files[index].id)
  }
  return next
}

/** Drops selected ids that are no longer among the loaded files. */
export function pruneGallerySelection(selected: ReadonlySet<string>, files: readonly Pick<GalleryFile, 'id'>[]): Set<string> {
  const loaded = new Set(files.map(file => file.id))
  return new Set([...selected].filter(id => loaded.has(id)))
}

/** Selected files in feed order, ready for bulk actions. */
export function selectedGalleryFiles<T extends Pick<GalleryFile, 'id'>>(files: readonly T[], selected: ReadonlySet<string>): T[] {
  return files.filter(file => selected.has(file.id))
}
