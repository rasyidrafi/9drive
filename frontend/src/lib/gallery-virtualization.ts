import type { GalleryFile } from './gallery'

export type TimelineItem = {
  file: GalleryFile
  day: string
  label: string
  video: boolean
}

export type TimelineDay = {
  day: string
  label: string
  start: number
  end: number
}

export type TimelineData = {
  items: readonly TimelineItem[]
  days: readonly TimelineDay[]
  indexById: ReadonlyMap<string, number>
}

// WHY: Appends reuse objects, so only new files need date formatting.
export function indexTimeline(files: readonly GalleryFile[], { dates, cache }: {
  dates: (file: GalleryFile) => Pick<TimelineItem, 'day' | 'label'>
  cache: WeakMap<GalleryFile, TimelineItem>
}): TimelineData {
  const items: TimelineItem[] = []
  const days: TimelineDay[] = []
  const indexById = new Map<string, number>()
  for (const file of files) {
    let item = cache.get(file)
    if (!item) {
      if (!/^(image|video)\//i.test(file.mimeType)) continue
      const { day, label } = dates(file)
      item = { file, day, label, video: /^video\//i.test(file.mimeType) }
      cache.set(file, item)
    }
    // WHY: Group only contiguous dates to preserve server order for selection and previews.
    const last = days.at(-1)
    if (last?.day === item.day) last.end++
    else days.push({ day: item.day, label: item.label, start: items.length, end: items.length + 1 })
    indexById.set(file.id, items.length)
    items.push(item)
  }
  return { items, days, indexById }
}

export function timelineFileAt(data: TimelineData, index: number) {
  if (!Number.isInteger(index) || index < 0) return undefined
  return data.items.at(index)?.file
}

function requiredAt<Item>(items: readonly Item[], index: number): Item {
  const item = Number.isInteger(index) && index >= 0 ? items.at(index) : undefined
  if (item === undefined) throw new RangeError('Timeline index out of bounds')
  return item
}

export function timelineIndexOf(data: TimelineData, id: string) {
  const index = data.indexById.get(id)
  return index !== undefined && timelineFileAt(data, index)?.id === id ? index : undefined
}

export function timelineRange(data: TimelineData, { selected, anchor, target, limit }: {
  selected: ReadonlySet<string>; anchor: string; target: string; limit: number
}) {
  const first = timelineIndexOf(data, anchor)
  const last = timelineIndexOf(data, target)
  if (first === undefined || last === undefined) return selected
  const next = new Set(selected)
  const end = Math.max(first, last)
  for (let index = Math.min(first, last); index <= end && next.size < limit; index++) {
    next.add(requiredAt(data.items, index).file.id)
  }
  return next
}

export function selectedTimelineFiles(data: TimelineData, selected: ReadonlySet<string>) {
  return Array.from(selected, (id) => timelineIndexOf(data, id))
    .filter((index) => index !== undefined)
    .sort((left, right) => left - right)
    .map((index) => requiredAt(data.items, index).file)
}

const MAX_SCROLL_HEIGHT = 8_000_000 // WHY: Stay below browser scroll coordinate limits.
const DAY_GAP = 27
const HEADER_GAP = 16
const OVERSCAN = 400
const MOBILE_WIDTH = 540
const NARROW_WIDTH = 760
const MEDIUM_WIDTH = 960
const REGULAR_GAP = { min: 16, max: 34, viewportFraction: .021 }
const MOBILE_GEOMETRY = { headingHeight: 24, ratio: 1.43, compactGap: 8 }
const DESKTOP_GEOMETRY = { headingHeight: 27, ratio: 1.62, compactGap: 12 }
const COMPACT_NAME = { nameGap: 6, nameHeight: 18 }
const REGULAR_NAME = { nameGap: 10, nameHeight: 21 }
const COLUMN_COUNTS = {
  mobile: { compact: 3, regular: 2 },
  narrow: { compact: 4, regular: 2 },
  medium: { compact: 5, regular: 3 },
  wide: { compact: 6, regular: 4 },
}

function columnCounts(viewportWidth: number) {
  if (viewportWidth <= MOBILE_WIDTH) return COLUMN_COUNTS.mobile
  if (viewportWidth <= NARROW_WIDTH) return COLUMN_COUNTS.narrow
  if (viewportWidth <= MEDIUM_WIDTH) return COLUMN_COUNTS.medium
  return COLUMN_COUNTS.wide
}

function regularGaps(viewportWidth: number) {
  if (viewportWidth <= MOBILE_WIDTH) return { columnGap: 14, rowGap: 18 }
  const { min, max, viewportFraction } = REGULAR_GAP
  return { columnGap: Math.min(max, Math.max(min, viewportWidth * viewportFraction)), rowGap: 24 }
}

// WHY: The canvas passes this measured geometry to CSS.
export function timelineMetrics({ width, viewportWidth, compact, list }: { width: number; viewportWidth: number; compact: boolean; list?: boolean }) {
  const { headingHeight, ratio, compactGap } = viewportWidth <= MOBILE_WIDTH ? MOBILE_GEOMETRY : DESKTOP_GEOMETRY
  if (list) return { columns: 1, columnGap: 0, rowGap: 12, nameGap: 0, nameHeight: 0, headingHeight, tileHeight: 64 }
  const columns = columnCounts(viewportWidth)[compact ? 'compact' : 'regular']
  const { columnGap, rowGap } = compact ? { columnGap: compactGap, rowGap: compactGap } : regularGaps(viewportWidth)
  const { nameGap, nameHeight } = compact ? COMPACT_NAME : REGULAR_NAME
  const tileHeight = Math.max(1, (width - (columns - 1) * columnGap) / columns / ratio)
  return { columns, columnGap, rowGap, nameGap, nameHeight, headingHeight, tileHeight }
}

type Metrics = ReturnType<typeof timelineMetrics>

// WHY: A prefix per day survives width changes that keep the same column count.
export function timelineRowCounts(days: readonly TimelineDay[], columns: number) {
  const counts = new Uint32Array(days.length + 1)
  for (const [index, day] of days.entries()) counts[index + 1] = (counts.at(index) ?? 0) + Math.ceil((day.end - day.start) / columns)
  return counts
}

export function timelineLayout(data: TimelineData, { metrics, rowCounts }: { metrics: Metrics; rowCounts: Uint32Array }) {
  const { rowGap, nameGap, nameHeight, headingHeight, tileHeight } = metrics
  const header = DAY_GAP + headingHeight + HEADER_GAP
  const rowHeight = tileHeight + nameGap + nameHeight
  const stride = rowHeight + rowGap
  const dayTop = (index: number) => {
    const prefix = Number.isInteger(index) && index >= 0 ? rowCounts.at(index) : undefined
    return (prefix ?? NaN) * stride + index * (header - rowGap)
  }
  const height = dayTop(data.days.length)
  return { data, metrics, header, rowHeight, stride, dayTop, height, scrollHeight: Math.min(height, MAX_SCROLL_HEIGHT) }
}

export type TimelineLayout = ReturnType<typeof timelineLayout>

// WHY: Search a zero-based prefix without including its end sentinel.
function atOrBefore(target: number, { length, valueAt }: { length: number; valueAt: (index: number) => number }) {
  let low = 0
  let high = length
  while (low + 1 < high) {
    const mid = (low + high) >>> 1
    if (valueAt(mid) <= target) low = mid
    else high = mid
  }
  return low
}

export function timelineDayAtItem(layout: TimelineLayout, index: number) {
  const { days } = layout.data
  return atOrBefore(index, { length: days.length, valueAt: (day) => requiredAt(days, day).start })
}

function timelineDayAtOffset(layout: TimelineLayout, offset: number) {
  return atOrBefore(offset, { length: layout.data.days.length, valueAt: layout.dayTop })
}

export function timelineRow(layout: TimelineLayout, { dayIndex, rowIndex }: { dayIndex: number; rowIndex: number }) {
  const { columns } = layout.metrics
  const day = requiredAt(layout.data.days, dayIndex)
  const start = day.start + rowIndex * columns
  return {
    start,
    end: Math.min(day.end, start + columns),
    top: layout.dayTop(dayIndex) + layout.header + rowIndex * layout.stride,
  }
}

export function timelineItemRow(layout: TimelineLayout, index: number) {
  const dayIndex = timelineDayAtItem(layout, index)
  const rowIndex = Math.floor((index - requiredAt(layout.data.days, dayIndex).start) / layout.metrics.columns)
  return { dayIndex, rowIndex, ...timelineRow(layout, { dayIndex, rowIndex }) }
}

// WHY: Scale scrollbar travel, not tiles or scrolling beyond the timeline.
function mapGalleryScrollOffset(offset: number, { from, to, viewportHeight }: { from: number; to: number; viewportHeight: number }) {
  if (from === to || offset <= 0) return offset
  const fromTravel = Math.max(1, from - viewportHeight)
  const toTravel = Math.max(1, to - viewportHeight)
  return offset >= fromTravel ? toTravel + (offset - fromTravel) : offset * toTravel / fromTravel
}

export function timelineVirtualTop(layout: TimelineLayout, { scrollTop, viewportHeight }: { scrollTop: number; viewportHeight: number }) {
  return mapGalleryScrollOffset(scrollTop, { from: layout.scrollHeight, to: layout.height, viewportHeight })
}

export function timelineScrollTop(layout: TimelineLayout, { virtualTop, viewportHeight }: { virtualTop: number; viewportHeight: number }) {
  return mapGalleryScrollOffset(virtualTop, { from: layout.height, to: layout.scrollHeight, viewportHeight })
}

export type TimelineSlice = {
  dayIndex: number
  rows: number[]
}

function retainFocus(result: TimelineSlice[], { dayIndex, rowIndex }: ReturnType<typeof timelineItemRow>) {
  const place = result.findIndex((slice) => slice.dayIndex >= dayIndex)
  if (place < 0) {
    result.push({ dayIndex, rows: [rowIndex] })
    return
  }
  const slice = requiredAt(result, place)
  if (slice.dayIndex !== dayIndex) result.splice(place, 0, { dayIndex, rows: [rowIndex] })
  else if (!slice.rows.includes(rowIndex)) {
    if (rowIndex < slice.rows[0]) slice.rows.unshift(rowIndex)
    else slice.rows.push(rowIndex)
  }
}

// WHY: Windowing cost follows visible rows, not the number of files per day.
export function timelineWindow(layout: TimelineLayout, { top, viewportHeight, pinnedIndex }: {
  top: number; viewportHeight: number; pinnedIndex?: number
}): TimelineSlice[] {
  const { days } = layout.data
  const from = Math.max(0, top - OVERSCAN)
  const to = Math.min(layout.height, top + viewportHeight + OVERSCAN)
  const result: TimelineSlice[] = []
  if (from < to) {
    for (let dayIndex = timelineDayAtOffset(layout, from); dayIndex < days.length && layout.dayTop(dayIndex) < to; dayIndex++) {
      const firstRowTop = layout.dayTop(dayIndex) + layout.header
      const { start: dayStart, end: dayEnd } = requiredAt(days, dayIndex)
      const rowCount = Math.ceil((dayEnd - dayStart) / layout.metrics.columns)
      const start = Math.max(0, Math.floor((from - firstRowTop) / layout.stride))
      const end = Math.min(rowCount, Math.ceil((to - firstRowTop) / layout.stride))
      const rows: number[] = []
      for (let row = start; row < end; row++) rows.push(row)
      result.push({ dayIndex, rows })
    }
  }
  if (pinnedIndex !== undefined) {
    retainFocus(result, timelineItemRow(layout, pinnedIndex))
  }
  return result
}

export function timelineAnchor(layout: TimelineLayout, virtualTop: number) {
  if (virtualTop <= 0 || virtualTop >= layout.height) return null
  const dayIndex = timelineDayAtOffset(layout, virtualTop)
  const rowIndex = Math.max(0, Math.floor((virtualTop - layout.dayTop(dayIndex) - layout.header) / layout.stride))
  const row = timelineRow(layout, { dayIndex, rowIndex })
  return { id: requiredAt(layout.data.items, row.start).file.id, index: row.start, offset: virtualTop - row.top }
}

export function restoreTimelineAnchor(layout: TimelineLayout, anchor: NonNullable<ReturnType<typeof timelineAnchor>>) {
  if (layout.data.items.length === 0) return 0
  const index = layout.data.indexById.get(anchor.id) ?? Math.min(anchor.index, layout.data.items.length - 1)
  return timelineItemRow(layout, index).top + Math.max(-layout.header, Math.min(layout.stride - 1, anchor.offset))
}

function adjacentRowTarget(layout: TimelineLayout, { index, rowStart, next }: { index: number; rowStart: number; next: number }) {
  if (next < 0 || next >= layout.data.items.length) return index
  const other = timelineItemRow(layout, next)
  return Math.min(other.end - 1, other.start + index - rowStart)
}

export function timelineArrowTarget(layout: TimelineLayout, { index, key, wholeTimeline }: {
  index: number; key: string; wholeTimeline: boolean
}) {
  const { items } = layout.data
  const row = timelineItemRow(layout, index)
  switch (key) {
    case 'Home': return wholeTimeline ? 0 : row.start
    case 'End': return wholeTimeline ? items.length - 1 : row.end - 1
    case 'ArrowLeft': return Math.max(0, index - 1)
    case 'ArrowRight': return Math.min(items.length - 1, index + 1)
    case 'ArrowUp': return adjacentRowTarget(layout, { index, rowStart: row.start, next: row.start - 1 })
    case 'ArrowDown': return adjacentRowTarget(layout, { index, rowStart: row.start, next: row.end })
    default: return undefined
  }
}

export const timelineDayGap = DAY_GAP
export const timelineHeaderGap = HEADER_GAP
