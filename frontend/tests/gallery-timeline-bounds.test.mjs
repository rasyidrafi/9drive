import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  indexTimeline, selectedTimelineFiles, timelineFileAt, timelineIndexOf, timelineRange,
} from '../src/lib/gallery-virtualization.ts'

const makeData = () => indexTimeline(
  ['first', 'second', 'third'].map((id) => ({ id, mimeType: 'image/jpeg' })),
  { dates: () => ({ day: '2026-01-01', label: 'January 1' }), cache: new WeakMap() },
)

test('preview lookup rejects invalid positions and does not wrap negative positions', () => {
  const data = makeData()
  for (const index of [-1, 0.5, 3, NaN, Infinity]) assert.equal(timelineFileAt(data, index), undefined)
  assert.equal(timelineFileAt(data, 0)?.id, 'first')
  assert.equal(timelineFileAt(data, 2)?.id, 'third')
})

test('preview and selection ignore unloaded IDs and stale indexes without selecting a different file', () => {
  const data = makeData()
  data.indexById.set('negative', -1)
  data.indexById.set('past-end', data.items.length)
  data.indexById.set('moved', 1)
  const stale = ['unloaded', 'negative', 'past-end', 'moved']
  const selected = new Set(['third', ...stale, 'first'])
  assert.deepEqual(selectedTimelineFiles(data, selected).map(({ id }) => id), ['first', 'third'])
  for (const id of stale) {
    assert.equal(timelineIndexOf(data, id), undefined)
    assert.equal(timelineRange(data, { selected, anchor: 'first', target: id, limit: 10 }), selected)
    assert.equal(timelineRange(data, { selected, anchor: id, target: 'first', limit: 10 }), selected)
  }
})
