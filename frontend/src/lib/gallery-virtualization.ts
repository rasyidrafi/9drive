import type { GalleryFile } from './gallery'

export interface TimelineItem {
  file: GalleryFile
  day: string
  label: string
  video: boolean
}

export interface TimelineDay {
  day: string
  label: string
  start: number
  end: number
}

export interface TimelineData {
  items: readonly TimelineItem[]
  days: readonly TimelineDay[]
  indexById: ReadonlyMap<string, number>
}

/** The same file objects are reused on append. Don't reparse their dates or
 * reformat their labels when a later page arrives. Refreshes supply new data. */
export function indexTimeline(files: readonly GalleryFile[], dates: (file: GalleryFile) => Pick<TimelineItem, 'day' | 'label'>, cache: WeakMap<GalleryFile, TimelineItem>): TimelineData {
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
    const last = days.at(-1)
    if (last?.day === item.day) last.end++
    else days.push({ day: item.day, label: item.label, start: items.length, end: items.length + 1 })
    // Group contiguous dates; even an unusual repeated day must not reorder
    // the server's sequence (including ties) for previews and selection.
    indexById.set(file.id, items.length)
    items.push(item)
  }
  return { items, days, indexById }
}

export function timelineRange(data: TimelineData, selected: ReadonlySet<string>, anchor: string, target: string, limit: number) {
  const first = data.indexById.get(anchor)
  const last = data.indexById.get(target)
  if (first === undefined || last === undefined) return selected
  const next = new Set(selected)
  for (let index = Math.min(first, last); index <= Math.max(first, last) && next.size < limit; index++) {
    next.add(data.items[index].file.id)
  }
  return next
}

export function selectedTimelineFiles(data: TimelineData, selected: ReadonlySet<string>) {
  return Array.from(selected, (id) => data.indexById.get(id))
    .filter((index) => index !== undefined)
    .sort((a, b) => a - b)
    .map((index) => data.items[index].file)
}

const DAY_GAP = 27
const HEADER_GAP = 16
const MAX_SCROLL_HEIGHT = 8_000_000 // Below common browser layout/scroll coordinate limits.
const OVERSCAN = 400

/** Geometry is shared with CSS through the measured values applied to the canvas. */
export function timelineMetrics(width: number, viewportWidth: number, compact: boolean) {
  const mobile = viewportWidth <= 540
  const columns = compact ? (mobile ? 3 : viewportWidth <= 760 ? 4 : viewportWidth <= 960 ? 5 : 6)
    : viewportWidth <= 760 ? 2 : viewportWidth <= 960 ? 3 : 4
  const columnGap = compact ? (mobile ? 8 : 12) : mobile ? 14 : Math.min(34, Math.max(16, viewportWidth * .021))
  const rowGap = compact ? (mobile ? 8 : 12) : mobile ? 18 : 24
  const nameGap = compact ? 6 : 10
  const nameHeight = compact ? 18 : 21
  const headingHeight = mobile ? 24 : 27
  const tileHeight = Math.max(1, (width - (columns - 1) * columnGap) / columns / (mobile ? 1.43 : 1.62))
  return { columns, columnGap, rowGap, nameGap, nameHeight, headingHeight, tileHeight }
}

type Metrics = ReturnType<typeof timelineMetrics>

/** A prefix index of row counts, one entry per day, not one per tile or row.
 * Reused when the canvas width changes without changing the column count. */
export function timelineRowCounts(days: readonly TimelineDay[], columns: number) {
  const counts = new Uint32Array(days.length + 1)
  for (let i = 0; i < days.length; i++) counts[i + 1] = counts[i] + Math.ceil((days[i].end - days[i].start) / columns)
  return counts
}

export function timelineLayout(data: TimelineData, metrics: Metrics, rowCounts: Uint32Array) {
  const { rowGap, nameGap, nameHeight, headingHeight, tileHeight } = metrics
  const header = DAY_GAP + headingHeight + HEADER_GAP
  const rowHeight = tileHeight + nameGap + nameHeight
  const stride = rowHeight + rowGap
  const dayTop = (index: number) => rowCounts[index] * stride + index * (header - rowGap)
  const height = dayTop(data.days.length)
  return { data, metrics, header, rowHeight, stride, dayTop, height, scrollHeight: Math.min(height, MAX_SCROLL_HEIGHT) }
}

export type TimelineLayout = ReturnType<typeof timelineLayout>

// Upper bound: the last value no greater than the target. All calls use a
// prefix whose first entry is zero, and do not search its end sentinel.
function atOrBefore(length: number, target: number, valueAt: (index: number) => number) {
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
  return atOrBefore(days.length, index, (day) => days[day].start)
}

function timelineDayAtOffset(layout: TimelineLayout, offset: number) {
  return atOrBefore(layout.data.days.length, offset, layout.dayTop)
}

export function timelineRow(layout: TimelineLayout, dayIndex: number, rowIndex: number) {
  const { columns } = layout.metrics
  const day = layout.data.days[dayIndex]
  const start = day.start + rowIndex * columns
  return {
    start,
    end: Math.min(day.end, start + columns),
    top: layout.dayTop(dayIndex) + layout.header + rowIndex * layout.stride,
  }
}

export function timelineItemRow(layout: TimelineLayout, index: number) {
  const dayIndex = timelineDayAtItem(layout, index)
  const rowIndex = Math.floor((index - layout.data.days[dayIndex].start) / layout.metrics.columns)
  return { dayIndex, rowIndex, ...timelineRow(layout, dayIndex, rowIndex) }
}

/** Outside the timeline the header/footer still scroll at native speed.
 * Within a capped scroll extent only the scrollbar is scaled, not the tiles. */
function mapOffset(offset: number, from: number, to: number, viewportHeight: number) {
  if (from === to || offset <= 0) return offset
  const fromTravel = Math.max(1, from - viewportHeight)
  const toTravel = Math.max(1, to - viewportHeight)
  return offset >= fromTravel ? toTravel + (offset - fromTravel) : offset * toTravel / fromTravel
}

export function timelineVirtualTop(layout: TimelineLayout, scrollTop: number, viewportHeight: number) {
  return mapOffset(scrollTop, layout.scrollHeight, layout.height, viewportHeight)
}

export function timelineScrollTop(layout: TimelineLayout, virtualTop: number, viewportHeight: number) {
  return mapOffset(virtualTop, layout.height, layout.scrollHeight, viewportHeight)
}

export interface TimelineSlice {
  dayIndex: number
  rows: number[]
}

/** Find only viewport/overscan rows, plus at most one row of retained focus.
 * A day with 100k files costs the same to window as a typical day. */
export function timelineWindow(layout: TimelineLayout, top: number, viewportHeight: number, pinnedIndex?: number): TimelineSlice[] {
  const { days } = layout.data
  const from = Math.max(0, top - OVERSCAN)
  const to = Math.min(layout.height, top + viewportHeight + OVERSCAN)
  const result: TimelineSlice[] = []
  if (from < to) {
    for (let i = timelineDayAtOffset(layout, from); i < days.length && layout.dayTop(i) < to; i++) {
      const firstRowTop = layout.dayTop(i) + layout.header
      const rowCount = Math.ceil((days[i].end - days[i].start) / layout.metrics.columns)
      const start = Math.max(0, Math.floor((from - firstRowTop) / layout.stride))
      const end = Math.min(rowCount, Math.ceil((to - firstRowTop) / layout.stride))
      const rows: number[] = []
      for (let row = start; row < end; row++) rows.push(row)
      result.push({ dayIndex: i, rows })
    }
  }
  if (pinnedIndex !== undefined) {
    const { dayIndex, rowIndex } = timelineItemRow(layout, pinnedIndex)
    const place = result.findIndex((slice) => slice.dayIndex >= dayIndex)
    if (place < 0) result.push({ dayIndex, rows: [rowIndex] })
    else if (result[place].dayIndex !== dayIndex) result.splice(place, 0, { dayIndex, rows: [rowIndex] })
    else if (!result[place].rows.includes(rowIndex)) {
      const rows = result[place].rows
      if (rowIndex < rows[0]) rows.unshift(rowIndex)
      else rows.push(rowIndex)
    }
  }
  return result
}

export function timelineAnchor(layout: TimelineLayout, virtualTop: number) {
  if (virtualTop <= 0 || virtualTop >= layout.height) return null
  const dayIndex = timelineDayAtOffset(layout, virtualTop)
  const rowIndex = Math.max(0, Math.floor((virtualTop - layout.dayTop(dayIndex) - layout.header) / layout.stride))
  const row = timelineRow(layout, dayIndex, rowIndex)
  return { id: layout.data.items[row.start].file.id, index: row.start, offset: virtualTop - row.top }
}

export function restoreTimelineAnchor(layout: TimelineLayout, anchor: NonNullable<ReturnType<typeof timelineAnchor>>) {
  if (!layout.data.items.length) return 0
  const index = layout.data.indexById.get(anchor.id) ?? Math.min(anchor.index, layout.data.items.length - 1)
  return timelineItemRow(layout, index).top + Math.max(-layout.header, Math.min(layout.stride - 1, anchor.offset))
}

export function timelineArrowTarget(layout: TimelineLayout, index: number, key: string, wholeTimeline: boolean) {
  const { items } = layout.data
  const row = timelineItemRow(layout, index)
  switch (key) {
    case 'Home': return wholeTimeline ? 0 : row.start
    case 'End': return wholeTimeline ? items.length - 1 : row.end - 1
    case 'ArrowLeft': return Math.max(0, index - 1)
    case 'ArrowRight': return Math.min(items.length - 1, index + 1)
    case 'ArrowUp':
    case 'ArrowDown': {
      const next = key === 'ArrowUp' ? row.start - 1 : row.end
      if (next < 0 || next >= items.length) return index
      const other = timelineItemRow(layout, next)
      return Math.min(other.end - 1, other.start + index - row.start)
    }
    default: return undefined
  }
}

export const timelineDayGap = DAY_GAP
export const timelineHeaderGap = HEADER_GAP
