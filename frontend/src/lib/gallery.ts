import type { FilePresentation } from '@/data/drive-data'

export { GALLERY_SELECTION_LIMIT, pruneGallerySelection, selectedGalleryFiles, selectGalleryRange, toggleGallerySelection } from './gallery-selection.ts'

export type GalleryFile = {
  sizeBytes?: string
  thumbnailVersion: string
  presentation?: FilePresentation
  thumbnailPositionX?: number | null
  thumbnailPositionY?: number | null
  id: string
  name: string
  mimeType: string
  compressed?: boolean
  createdAt: string
  capturedAt?: string | null
  galleryAt?: string
  starred?: boolean
}

export type GalleryFilter = 'All' | 'Photos' | 'Videos'

const dayFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'long' })

function validDate(value: string | null | undefined): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function localDayKey(date: Date): string {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

export type GalleryDateSource = 'captured' | 'added' | 'gallery' | 'unknown'

export type GalleryDateInfo = {
  date: Date | null
  time: number
  day: string
  label: string
  source: GalleryDateSource
}

export function galleryDateInfo(file: Pick<GalleryFile, 'capturedAt' | 'createdAt' | 'galleryAt'>): GalleryDateInfo {
  const gallery = validDate(file.galleryAt)
  const captured = validDate(file.capturedAt)
  const added = validDate(file.createdAt)
  const date = gallery ?? captured ?? added
  if (!date) return { date: null, time: NaN, day: 'unknown-date', label: 'Unknown date', source: 'unknown' }
  let source: GalleryDateSource
  if (gallery) {
    source = captured?.getTime() === gallery.getTime() ? 'captured'
      : added?.getTime() === gallery.getTime() ? 'added'
        : 'gallery'
  } else {
    source = captured ? 'captured' : 'added'
  }
  return { date, time: date.getTime(), day: localDayKey(date), label: dayFormat.format(date), source }
}

export function galleryDateValue(file: Pick<GalleryFile, 'capturedAt' | 'createdAt' | 'galleryAt'>): string | null {
  return galleryDateInfo(file).date?.toISOString() ?? null
}

export type GalleryItem = {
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

export type GalleryDayGroup = {
  day: string
  label: string
  items: GalleryItem[]
}

// WHY: The server owns cursor ordering, including ties; keep input order within each day.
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

export function indexGallery(files: GalleryFile[]): GalleryItems {
  return groupGallery(files).flatMap((group) => group.items)
}

export function flattenGalleryGroups(groups: readonly GalleryDayGroup[]): GalleryItem[] {
  return groups.flatMap((group) => group.items)
}

export function filterGallery(items: GalleryItems, { kind, query, oldest }: { kind: GalleryFilter; query: string; oldest: boolean }) {
  const term = query.trim().toLocaleLowerCase()
  const matches = items.filter(item => (kind === 'All' || item.video === (kind === 'Videos')) && item.search.includes(term))
  return matches
    .sort((left, right) => {
      const leftUnknown = Number.isNaN(left.time)
      const rightUnknown = Number.isNaN(right.time)
      if (leftUnknown || rightUnknown) return Number(leftUnknown) - Number(rightUnknown)
      return oldest ? left.time - right.time : right.time - left.time
    })
}

export function selectedGalleryIndex(items: GalleryItems, id: string | null) {
  return id === null ? -1 : items.findIndex(item => item.file.id === id)
}
