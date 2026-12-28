import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { readFileSync } from 'node:fs'
import {
  GALLERY_SELECTION_LIMIT,
  filterGallery,
  galleryDateInfo,
  groupGallery,
  indexGallery,
  localDayKey,
  pruneGallerySelection,
  selectGalleryRange,
  selectedGalleryFiles,
  selectedGalleryIndex,
  toggleGallerySelection,
} from '../src/lib/gallery.ts'

const files = [
  { id: '1', name: 'Forest.JPG', mimeType: 'image/jpeg', createdAt: '2025-06-02T00:01:00' },
  { id: '2', name: 'Forest.mp4', mimeType: 'video/mp4', createdAt: '2025-06-01T23:59:00' },
  { id: '3', name: 'Sky.webp', mimeType: 'image/webp', createdAt: '2025-06-02T14:05:00' },
  { id: '4', name: 'Forest.png', mimeType: 'application/pdf', createdAt: '2025-06-03T12:00:00' },
]

test('gallery groups by local day added, preserving feed order and ignoring non-media', () => {
  // The feed (server) owns ordering now: indexGallery groups without resorting,
  // so input order [1, 2, 3] groups as 2025-06-02:[1, 3] then 2025-06-01:[2].
  const items = indexGallery(files)
  assert.deepEqual(items.map(({ file, day }) => [file.id, day]), [
    ['1', '2025-06-02'], ['3', '2025-06-02'], ['2', '2025-06-01'],
  ])
})

test('gallery filters dates, names and media types without changing the source order', () => {
  const items = indexGallery(files)
  const ids = (kind, query, oldest = false) => filterGallery(items, { kind, query, oldest }).map(item => item.file.id)
  assert.deepEqual(ids('Photos', ' FOREST '), ['1'])
  assert.deepEqual(ids('Videos', 'forest'), ['2'])
  assert.deepEqual(ids('Videos', '2025-06-02'), [])
  assert.deepEqual(ids('All', items[0].label, true), ['1', '3'])
  assert.deepEqual(ids('All', ''), ['3', '1', '2'])
})

test('a refreshed timeline follows the previewed file, not its old position', () => {
  const file = id => ({ id: String(id), name: `${id}.jpg`, mimeType: 'image/jpeg', createdAt: `2026-01-0${id}T12:00:00Z` })
  const initial = indexGallery([file(1), file(2)])
  const refreshed = indexGallery([file(3), file(1), file(2)])
  assert.equal(selectedGalleryIndex(initial, '2'), 1)
  assert.equal(selectedGalleryIndex(refreshed, '2'), 2)
  assert.equal(selectedGalleryIndex(initial, '3'), -1)
  assert.equal(selectedGalleryIndex(initial, null), -1)
})

test('groupGallery preserves server order and tie order; it only groups by local day', () => {
  // Same instant for all: the server (galleryAt, id) order must survive intact.
  const same = '2026-03-10T12:00:00Z'
  const tied = [
    { id: 'c', name: 'c.jpg', mimeType: 'image/jpeg', createdAt: '2020-01-01T00:00:00Z', galleryAt: same },
    { id: 'b', name: 'b.jpg', mimeType: 'image/jpeg', createdAt: '2020-01-01T00:00:00Z', galleryAt: same },
    { id: 'a', name: 'a.jpg', mimeType: 'image/jpeg', createdAt: '2020-01-01T00:00:00Z', galleryAt: same },
  ]
  const groups = groupGallery(tied)
  assert.deepEqual(groups.flatMap((g) => g.items.map((i) => i.file.id)), ['c', 'b', 'a'])
  assert.equal(groups.length, 1)
  assert.equal(groups[0].day, localDayKey(new Date(same)))

  // Newest-first server order with an older day in between keeps first-seen day order.
  const ordered = [
    { id: '1', name: '1.jpg', mimeType: 'image/jpeg', createdAt: 'x', galleryAt: '2026-03-10T10:00:00' },
    { id: '2', name: '2.jpg', mimeType: 'image/jpeg', createdAt: 'x', galleryAt: '2026-03-09T10:00:00' },
    { id: '3', name: '3.jpg', mimeType: 'image/jpeg', createdAt: 'x', galleryAt: '2026-03-10T09:00:00' },
  ]
  assert.deepEqual(groupGallery(ordered).map((g) => [g.day, g.items.map((i) => i.file.id)]), [
    ['2026-03-10', ['1', '3']],
    ['2026-03-09', ['2']],
  ])
  // Non-media stays out even when the server is asked for media only.
  assert.deepEqual(groupGallery([{ id: '9', name: '9.pdf', mimeType: 'application/pdf', createdAt: '2026-03-10T10:00:00' }]), [])
})

test('effective gallery date prefers galleryAt, then capturedAt, then createdAt', () => {
  const byGallery = galleryDateInfo({ createdAt: '2020-01-01T00:00:00Z', capturedAt: '2021-06-01T00:00:00Z', galleryAt: '2022-09-03T04:05:06Z' })
  assert.equal(byGallery.day, localDayKey(new Date('2022-09-03T04:05:06Z')))
  assert.equal(byGallery.time, Date.parse('2022-09-03T04:05:06Z'))

  const byCapture = galleryDateInfo({ createdAt: '2020-01-01T00:00:00Z', capturedAt: '2021-06-01T12:00:00Z' })
  assert.equal(byCapture.source, 'captured')
  assert.equal(byCapture.day, localDayKey(new Date('2021-06-01T12:00:00Z')))

  const byAdded = galleryDateInfo({ createdAt: '2020-01-01T00:00:00Z', capturedAt: null })
  assert.equal(byAdded.source, 'added')
  assert.equal(byAdded.day, localDayKey(new Date('2020-01-01T00:00:00Z')))

  // Bad values fall through rather than breaking the timeline.
  const fallback = galleryDateInfo({ createdAt: '2020-01-01T00:00:00Z', capturedAt: 'not-a-date', galleryAt: '' })
  assert.equal(fallback.source, 'added')
  assert.equal(fallback.day, localDayKey(new Date('2020-01-01T00:00:00Z')))

  const unknown = galleryDateInfo({ createdAt: 'nope', capturedAt: null })
  assert.equal(unknown.source, 'unknown')
  assert.equal(unknown.day, 'unknown-date')
  assert.equal(unknown.label, 'Unknown date')
  assert.ok(Number.isNaN(unknown.time))

  // Items carry the effective date, starred flag and source into the UI.
  const [item] = groupGallery([
    { id: '1', name: 'a.jpg', mimeType: 'image/jpeg', createdAt: '2020-01-01T00:00:00Z', capturedAt: '2021-06-01T12:00:00Z', starred: true },
  ]).flatMap((g) => g.items)
  assert.equal(item.day, localDayKey(new Date('2021-06-01T12:00:00Z')))
  assert.equal(item.dateSource, 'captured')
  assert.equal(item.starred, true)
  assert.equal(item.video, false)
})

test('filterGallery is stable for equal times in both directions', () => {
  const tied = indexGallery([
    { id: 'c', name: 'c.jpg', mimeType: 'image/jpeg', createdAt: '2026-03-10T12:00:00Z' },
    { id: 'b', name: 'b.jpg', mimeType: 'image/jpeg', createdAt: '2026-03-10T12:00:00Z' },
    { id: 'a', name: 'a.jpg', mimeType: 'image/jpeg', createdAt: '2026-03-10T12:00:00Z' },
  ])
  assert.deepEqual(filterGallery(tied, { kind: 'All', query: '', oldest: false }).map((i) => i.file.id), ['c', 'b', 'a'])
  assert.deepEqual(filterGallery(tied, { kind: 'All', query: '', oldest: true }).map((i) => i.file.id), ['c', 'b', 'a'])
})

test('selection toggles are capped at 100 and never mutate the input set', () => {
  assert.equal(GALLERY_SELECTION_LIMIT, 100)
  const full = new Set(Array.from({ length: 100 }, (_, i) => `id-${i}`))
  assert.equal(toggleGallerySelection(full, { id: 'extra' }).size, 100)
  assert.equal(toggleGallerySelection(full, { id: 'extra' }).has('extra'), false)
  // Deselecting still works at the cap.
  const removed = toggleGallerySelection(full, { id: 'id-0' })
  assert.equal(removed.size, 99)
  assert.equal(removed.has('id-0'), false)
  assert.equal(full.size, 100)

  const one = toggleGallerySelection(new Set(), { id: 'a' })
  assert.deepEqual([...toggleGallerySelection(one, { id: 'b' })], ['a', 'b'])
  assert.deepEqual([...toggleGallerySelection(one, { id: 'a' })], [])
  assert.deepEqual([...toggleGallerySelection(one, { id: 'b', limit: 1 })], ['a'])
})

test('range selection follows feed order in both directions and stops at the limit', () => {
  const feed = ['1', '2', '3', '4', '5'].map((id) => ({ id }))
  assert.deepEqual([...selectGalleryRange(feed, { selected: new Set(), anchorId: '2', targetId: '4' })], ['2', '3', '4'])
  assert.deepEqual([...selectGalleryRange(feed, { selected: new Set(), anchorId: '4', targetId: '2' })], ['2', '3', '4'])
  assert.deepEqual([...selectGalleryRange(feed, { selected: new Set(['5']), anchorId: '1', targetId: '3' })], ['5', '1', '2', '3'])
  // Unknown endpoints change nothing.
  assert.deepEqual([...selectGalleryRange(feed, { selected: new Set(['1']), anchorId: '1', targetId: 'missing' })], ['1'])
  assert.deepEqual([...selectGalleryRange(feed, { selected: new Set(), anchorId: 'missing', targetId: '2' })], [])

  const many = Array.from({ length: 150 }, (_, i) => ({ id: `f${i}` }))
  const ranged = selectGalleryRange(many, { selected: new Set(), anchorId: 'f0', targetId: 'f149' })
  assert.equal(ranged.size, 100)
  assert.equal(ranged.has('f99'), true)
  assert.equal(ranged.has('f100'), false)
  // A partial selection leaves room for only the rest.
  const partial = selectGalleryRange(many, { selected: new Set(['f0', 'f1']), anchorId: 'f0', targetId: 'f149' })
  assert.equal(partial.size, 100)
})

test('selection prunes vanished files and resolves in feed order', () => {
  const feed = [{ id: '1' }, { id: '2' }, { id: '3' }]
  assert.deepEqual([...pruneGallerySelection(new Set(['3', 'gone', '1']), feed)], ['3', '1'])
  assert.deepEqual(selectedGalleryFiles(feed, new Set(['3', '1'])).map((f) => f.id), ['1', '3'])
  assert.deepEqual(selectedGalleryFiles(feed, new Set()), [])
})


test('gallery uses shared thumbnail overlays and preserves list metadata controls', () => {
  const timeline = readFileSync(new URL('../src/modules/gallery/gallery-timeline.tsx', import.meta.url), 'utf8')
  const css = readFileSync(new URL('../src/pages/gallery.css', import.meta.url), 'utf8')
  assert.match(timeline, /memo\(FileThumbnail\)/)
  assert.match(timeline, /<GalleryCover file=\{file\} starred=\{file.starred\}/)
  assert.match(timeline, /Preview \${video \? 'video' : 'photo'}/)
  assert.doesNotMatch(timeline, /gallery-badge/)
  assert.match(css, /\.gallery\[data-metadata=false\] \.file-thumbnail-metadata/)
  assert.match(css, /\.gallery\[data-metadata=false\]\[data-size-sort=false\] \.file-thumbnail-size/)
  assert.match(css, /\.gallery\[data-mode=list\] \.gallery-meta \{ display: flex;/)
})
