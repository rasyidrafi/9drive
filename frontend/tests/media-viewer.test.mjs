import test from 'node:test'
import assert from 'node:assert/strict'
import { constrainPan, filmstripIndices } from '../src/lib/media-viewer.ts'

test('filmstrip stays bounded and includes the selected image at both ends of large collections', () => {
  for (const index of [0, 1, 42000, 99998, 99999]) {
    const items = filmstripIndices(index, 100000)
    assert.equal(items.length, 15)
    assert.ok(items.includes(index))
    assert.ok(items[0] >= 0 && items.at(-1) < 100000)
  }
  assert.deepEqual(filmstripIndices(1, 3), [0, 1, 2])
})

test('portrait and landscape images can pan only along enlarged axes and reset at fit', () => {
  assert.deepEqual(constrainPan(600, 400, 300, 800, 2, 500, -300), { x: 0, y: -200 })
  assert.deepEqual(constrainPan(600, 400, 1200, 400, 2, 400, 300), { x: 300, y: 0 })
  assert.deepEqual(constrainPan(600, 400, 1200, 400, 1, 300, 30), { x: 0, y: 0 })
})
