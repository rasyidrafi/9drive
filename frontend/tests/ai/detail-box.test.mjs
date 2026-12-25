import assert from 'node:assert/strict'
import test from 'node:test'
import { boxColor, layoutBoxes } from '../../src/lib/detail-box.ts'

const boxes = ['person', 'handbag'].map(label => ({ label, score: .7, box: [0, 0, .5, 1] }))

test('overlapping objects have separate labels and matching list colors', () => {
  const [a, b] = layoutBoxes(boxes, 400, 200, 1, 1, { x: 0, y: 0 })
  assert.equal(a.x, 100)
  assert.equal(a.text, '1 · person')
  assert.equal(b.text, '2 · handbag')
  assert.equal(b.color, boxColor(1))
  assert.notEqual(a.color, b.color)
  assert.ok(b.tag.y >= a.tag.y + 20)
  assert.ok(b.tag.y + 20 <= 200)
})

test('zoom and pan keep visible labels in bounds and preserve detection numbers', () => {
  const items = layoutBoxes([boxes[0], { ...boxes[1], box: [.9, .5, 1, 1] }], 200, 200, 1, 2, { x: -100, y: 0 })
  assert.equal(items.length, 1)
  assert.equal(items[0].index, 1)
  assert.equal(items[0].x, 160)
  assert.ok(items[0].tag.x + items[0].tag.width <= 200)
})
