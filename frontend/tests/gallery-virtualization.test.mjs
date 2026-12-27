import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { galleryDateInfo } from '../src/lib/gallery.ts'
import {
  indexTimeline, restoreTimelineAnchor, selectedTimelineFiles, timelineAnchor, timelineArrowTarget,
  timelineFileAt, timelineItemRow, timelineLayout, timelineMetrics, timelineRange, timelineRow, timelineRowCounts,
  timelineScrollTop, timelineVirtualTop, timelineWindow,
} from '../src/lib/gallery-virtualization.ts'

const size = 100_000
const start = Date.UTC(1700, 0, 1, 12)
const dayMs = 86_400_000
const files = (length, perDay, prefix = 'file') => Array.from({ length }, (_, index) => ({
  id: `${prefix}-${index}`,
  name: `${prefix} ${index}`,
  mimeType: index % 7 === 0 ? 'video/mp4' : 'image/jpeg',
  createdAt: new Date(start + Math.floor(index / perDay) * dayMs).toISOString(),
}))
const indexFiles = (input) => indexTimeline(input, { dates: galleryDateInfo, cache: new WeakMap() })
const makeLayout = (data, viewport = 1440, width = 1280, compact = false) => {
  const metrics = timelineMetrics({ width, viewportWidth: viewport, compact })
  return timelineLayout(data, { metrics, rowCounts: timelineRowCounts(data.days, metrics.columns) })
}
const rendered = (layout, slices) => slices.flatMap(({ dayIndex, rows }) => rows.flatMap((rowIndex) => {
  const row = timelineRow(layout, { dayIndex, rowIndex })
  return layout.data.items.slice(row.start, row.end).map((item) => item.file.id)
}))

test('timeline lookups do not wrap negative indices, but anchors retain negative row offsets', () => {
  const layout = makeLayout(indexFiles(files(4, 2)))
  assert.equal(timelineFileAt(layout.data, -1), undefined)
  assert.throws(() => timelineRow(layout, { dayIndex: -1, rowIndex: 0 }), RangeError)
  assert.ok(Number.isNaN(layout.dayTop(-1)))

  const top = layout.dayTop(1) + 1
  const anchor = timelineAnchor(layout, top)
  assert.equal(anchor.id, 'file-2')
  assert.ok(anchor.offset < 0)
  assert.equal(restoreTimelineAnchor(layout, anchor), top)
})

test('100k distinct days: window mounts bounded headers and tiles, even after a deep scrollbar jump', () => {
  // Use synthetic UTC day keys so historical local zone changes (including
  // a repeated calendar day) don't change this fixture's group count.
  const dates = (file) => {
    const day = file.createdAt.slice(0, 10)
    return { day, label: day }
  }
  const data = indexTimeline(files(size, 1), { dates, cache: new WeakMap() })
  const layout = makeLayout(data)
  assert.equal(data.days.length, size)
  assert.ok(layout.height > layout.scrollHeight, 'synthetic timeline exceeds the safe browser spacer height')
  const height = 800
  for (const index of [0, 16, 24_947, 65_001, size - 1]) {
    const logical = timelineItemRow(layout, index).top
    const physical = timelineScrollTop(layout, { virtualTop: logical, viewportHeight: height })
    const top = timelineVirtualTop(layout, { scrollTop: physical, viewportHeight: height })
    assert.ok(Math.abs(top - logical) < .001)
    const slices = timelineWindow(layout, { top, viewportHeight: height })
    const ids = rendered(layout, slices)
    assert.ok(slices.length < 12, `bounded headings at index ${index}`)
    assert.ok(ids.length < 12, `bounded tiles at index ${index}`)
    assert.ok(ids.includes(`file-${index}`))
    assert.ok(slices.every(({ dayIndex }, i) => !i || dayIndex === slices[i - 1].dayIndex + 1))
  }
  assert.equal(timelineVirtualTop(layout, { scrollTop: layout.scrollHeight - height, viewportHeight: height }), layout.height - height)
  assert.equal(timelineVirtualTop(layout, { scrollTop: layout.scrollHeight + 1, viewportHeight: height }), layout.height + 1)
  assert.equal(timelineVirtualTop(layout, { scrollTop: -220, viewportHeight: height }), -220)
  assert.ok(rendered(layout, timelineWindow(layout, { top: layout.height - height, viewportHeight: height })).includes(`file-${size - 1}`))
})

test('100k items on one day: rows are bounded on desktop and mobile, with only one pinned distant row', () => {
  const data = indexFiles(files(size, size))
  assert.equal(data.days.length, 1)
  assert.deepEqual(data.items.slice(0, 4).map(({ file }) => file.id), ['file-0', 'file-1', 'file-2', 'file-3'])
  for (const [width, canvas] of [[320, 291], [390, 355], [540, 491], [768, 706], [1024, 922], [1440, 1280]]) {
    for (const compact of [false, true]) {
      const layout = makeLayout(data, width, canvas, compact)
      const { columns } = layout.metrics
      const target = timelineItemRow(layout, 70_000)
      const slices = timelineWindow(layout, { top: target.top, viewportHeight: 880, pinnedIndex: 4 })
      const ids = rendered(layout, slices)
      assert.equal(slices.length, 1)
      assert.ok(ids.includes('file-70000'))
      assert.ok(ids.includes('file-4'))
      assert.ok(ids.length < 160, `bounded tiles at ${width}px, compact=${compact}`)
      const noPin = rendered(layout, timelineWindow(layout, { top: target.top, viewportHeight: 880 }))
      assert.ok(noPin.length >= 2 * columns)
      assert.equal(ids.length, noPin.length + columns)
      assert.equal(new Set(ids).size, ids.length)
      assert.deepEqual(ids.slice(columns), noPin)
      const last = timelineItemRow(layout, size - 1)
      assert.equal(last.end, size)
      assert.ok(rendered(layout, timelineWindow(layout, { top: layout.height - 880, viewportHeight: 880, pinnedIndex: size - 1 })).includes(`file-${size - 1}`))
      assert.deepEqual(rendered(layout, timelineWindow(layout, { top: -2000, viewportHeight: 880 })), [])
    }
  }
})

test('date and selection indexing follows the actual feed including repeated days and non-media', () => {
  const input = files(5, 2)
  const cache = new WeakMap()
  let formatted = 0
  const date = (file) => { formatted++; return galleryDateInfo(file) }
  const first = indexTimeline(input.slice(0, 2), { dates: date, cache })
  const next = indexTimeline([input[0], input[1], input[3], { ...input[4], mimeType: 'text/plain' }, input[2], input[4]], { dates: date, cache })
  assert.equal(first.items[0], next.items[0])
  assert.equal(formatted, 5)
  assert.equal(next.days.length, 3)
  assert.deepEqual(next.items.map(({ file }) => file.id), ['file-0', 'file-1', 'file-3', 'file-2', 'file-4'])
  assert.deepEqual([...timelineRange(next, { selected: new Set(['file-4']), anchor: 'file-2', target: 'file-1', limit: 3 })], ['file-4', 'file-1', 'file-3'])
  assert.deepEqual(selectedTimelineFiles(next, new Set(['file-4', 'removed', 'file-1', 'file-3'])).map(({ id }) => id), ['file-1', 'file-3', 'file-4'])
  const later = indexFiles([input[2], input[0], input[4], input[3]])
  assert.equal(later.indexById.get('file-3'), 3, 'a refreshed preview follows its ID rather than its old index')
  assert.equal(later.indexById.has('file-1'), false)
  const repeated = indexFiles([input[0], input[2], input[1]])
  assert.equal(repeated.days.length, 3)
  assert.deepEqual(repeated.items.map(({ file }) => file.id), ['file-0', 'file-2', 'file-1'])
})

test('reflow and refreshed offsets restore the same loaded file near the viewport, not its old rank', () => {
  const input = files(1000, 19)
  const old = makeLayout(indexFiles(input), 1440, 1280)
  const row = timelineItemRow(old, 717)
  const anchor = timelineAnchor(old, row.top + 17)
  assert.equal(anchor.id, `file-${row.start}`)
  for (const layout of [makeLayout(old.data, 390, 355, true), makeLayout(indexFiles([...files(5, 1, 'new'), ...input]))]) {
    const restored = restoreTimelineAnchor(layout, anchor)
    assert.equal(restored, timelineItemRow(layout, layout.data.indexById.get(anchor.id)).top + 17)
    assert.ok(rendered(layout, timelineWindow(layout, { top: restored, viewportHeight: 750 })).includes(anchor.id))
  }
  const removed = makeLayout(indexFiles(input.filter((file) => file.id !== anchor.id)))
  assert.equal(restoreTimelineAnchor(removed, anchor), timelineItemRow(removed, anchor.index).top + 17)
})

test('keyboard destinations can cross partial rows, date boundaries, and unmounted windows', () => {
  const data = indexFiles(files(306, 9))
  const layout = makeLayout(data)
  const navigate = (index, key, wholeTimeline = false) => timelineArrowTarget(layout, { index, key, wholeTimeline })
  assert.equal(layout.metrics.columns, 4)
  assert.equal(navigate(7, 'ArrowDown'), 8)
  assert.equal(navigate(8, 'ArrowDown'), 9)
  assert.equal(navigate(12, 'ArrowUp'), 8)
  assert.equal(navigate(8, 'ArrowRight'), 9)
  assert.equal(navigate(9, 'ArrowLeft'), 8)
  assert.equal(navigate(7, 'Home'), 4)
  assert.equal(navigate(4, 'End'), 7)
  assert.equal(navigate(200, 'Home', true), 0)
  const last = navigate(4, 'End', true)
  const jump = timelineWindow(layout, { top: 0, viewportHeight: 750, pinnedIndex: last })
  assert.equal(last, data.items.length - 1)
  assert.ok(rendered(layout, jump).includes('file-305'))
  assert.equal(jump.at(-1).dayIndex, data.days.length - 1)
  assert.ok(rendered(layout, jump).length < 45)
})
