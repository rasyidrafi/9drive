import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { anchoredTop, fileWindow, mountedFiles } from '../src/lib/file-window.ts'

test('window covers visible rows with bounded overscan and no trailing gap', () => {
  for (const columns of [1, 2, 3, 4, 5, 6]) {
    const count = 5102
    const layout = { columns, height: 160, gap: columns === 1 ? 0 : 24 }
    const stride = layout.height + layout.gap
    const total = Math.ceil(count / columns) * stride - layout.gap
    for (const top of [-2200, -112, 0, 1, 800, 130000, total - 800, total + 100]) {
      const { start, end, height } = fileWindow(count, { layout, top, viewport: 800 })
      assert.equal(height, total)
      assert.equal(start % columns, 0)
      assert.ok(start >= 0 && end <= count && start < end && end - start < 100)
      assert.ok(start <= Math.max(0, Math.floor(top / stride)) * columns)
      assert.ok(end >= Math.min(count, Math.ceil((top + 800) / stride) * columns))
      if (top >= total - 800) assert.equal(end, count)
    }
  }
})

test('pinned focus and drag targets stay in order without rendering intervening rows', () => {
  assert.deepEqual(mountedFiles(5000, { start: 100, end: 103, focused: 1, dragging: 4999 }), [0, 1, 2, 100, 101, 102, 4999])
  assert.deepEqual(mountedFiles(3, { start: 0, end: 3, focused: 1, dragging: 1 }), [0, 1, 2])
  assert.deepEqual(mountedFiles(3, { start: 0, end: 3, focused: 99, dragging: 999 }), [0, 1, 2])
})

test('density and responsive changes preserve the visible file and row offset', () => {
  const wide = { columns: 6, height: 180, gap: 20 }
  const narrow = { columns: 3, height: 150, gap: 10 }
  assert.equal(anchoredTop({ top: 2050, before: wide, after: narrow }), 3240)
  assert.equal(anchoredTop({ top: 3240, before: narrow, after: wide }), 2050)
  assert.equal(anchoredTop({ top: -200, before: wide, after: narrow }), -200)
})
