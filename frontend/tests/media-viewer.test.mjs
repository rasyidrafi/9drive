import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { constrainPan, filmstripIndices } from '../src/lib/media-viewer.ts'

test('filmstrip stays bounded and includes the selected image at both ends of large collections', () => {
  for (const index of [0, 1, 42000, 99998, 99999]) {
    const items = filmstripIndices({ index, count: 100000 })
    assert.equal(items.length, 15)
    assert.ok(items.includes(index))
    assert.ok(items[0] >= 0 && items.at(-1) < 100000)
  }
  assert.deepEqual(filmstripIndices({ index: 1, count: 3 }), [0, 1, 2])
})

test('portrait and landscape images can pan only along enlarged axes and reset at fit', () => {
  assert.deepEqual(
    constrainPan({ width: 600, height: 400, naturalWidth: 300, naturalHeight: 800, zoom: 2, offsetX: 500, offsetY: -300 }),
    { left: 0, top: -200 },
  )
  assert.deepEqual(
    constrainPan({ width: 600, height: 400, naturalWidth: 1200, naturalHeight: 400, zoom: 2, offsetX: 400, offsetY: 300 }),
    { left: 300, top: 0 },
  )
  assert.deepEqual(
    constrainPan({ width: 600, height: 400, naturalWidth: 1200, naturalHeight: 400, zoom: 1, offsetX: 300, offsetY: 30 }),
    { left: 0, top: 0 },
  )
})
