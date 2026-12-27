import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { boxColor, layoutBoxes } from '../../src/lib/detail-box.ts'

const boxes = ['person', 'handbag'].map(label => ({ label, score: .7, box: [0, 0, .5, 1] }))

test('overlapping objects have separate labels and matching list colors', () => {
  const [a, b] = layoutBoxes({ boxes, width: 400, height: 200, aspect: 1, zoom: 1, pan: { left: 0, top: 0 } })
  assert.equal(a.left, 100)
  assert.equal(a.text, '1 · person')
  assert.equal(b.text, '2 · handbag')
  assert.equal(b.color, boxColor(1))
  assert.notEqual(a.color, b.color)
  assert.ok(b.tag.top >= a.tag.top + 20)
  assert.ok(b.tag.top + 20 <= 200)
})

test('zoom and pan keep visible labels in bounds and preserve detection numbers', () => {
  const items = layoutBoxes({ boxes: [boxes[0], { ...boxes[1], box: [.9, .5, 1, 1] }], width: 200, height: 200, aspect: 1, zoom: 2, pan: { left: -100, top: 0 } })
  assert.equal(items.length, 1)
  assert.equal(items[0].index, 1)
  assert.equal(items[0].left, 160)
  assert.ok(items[0].tag.left + items[0].tag.width <= 200)
})
