import assert from 'node:assert/strict'
import test from 'node:test'
import { filterGallery, indexGallery, selectedGalleryIndex } from '../src/lib/gallery.ts'

const files = [
  { id: '1', name: 'Forest.JPG', mimeType: 'image/jpeg', createdAt: '2025-06-02T00:01:00' },
  { id: '2', name: 'Forest.mp4', mimeType: 'video/mp4', createdAt: '2025-06-01T23:59:00' },
  { id: '3', name: 'Sky.webp', mimeType: 'image/webp', createdAt: '2025-06-02T14:05:00' },
  { id: '4', name: 'Forest.png', mimeType: 'application/pdf', createdAt: '2025-06-03T12:00:00' },
]

test('gallery groups by local day added and orders by time, ignoring non-media', () => {
  const items = indexGallery(files)
  assert.deepEqual(items.map(({ file, day }) => [file.id, day]), [
    ['3', '2025-06-02'], ['1', '2025-06-02'], ['2', '2025-06-01'],
  ])
})

test('gallery filters dates, names and media types without changing the source order', () => {
  const items = indexGallery(files)
  const ids = (kind, term, oldest = false) => filterGallery(items, kind, term, oldest).map(item => item.file.id)
  assert.deepEqual(ids('Photos', ' FOREST '), ['1'])
  assert.deepEqual(ids('Videos', 'forest'), ['2'])
  assert.deepEqual(ids('Videos', '2025-06-02'), [])
  assert.deepEqual(ids('All', items[0].label, true), ['1', '3'])
  assert.deepEqual(ids('All', ''), ['3', '1', '2'])
})

test('a refreshed timeline follows the previewed file, not its old position', () => {
  const file = id => ({ id: String(id), name: `${id}.jpg`, mimeType: 'image/jpeg', createdAt: `2026-01-0${id}T12:00:00Z` })
  const initial = indexGallery([file(1), file(2)])
  const refreshed = indexGallery([file(1), file(2), file(3)])
  assert.equal(selectedGalleryIndex(initial, '2'), 0)
  assert.equal(selectedGalleryIndex(refreshed, '2'), 1)
  assert.equal(selectedGalleryIndex(initial, '3'), -1)
  assert.equal(selectedGalleryIndex(initial, null), -1)
})
