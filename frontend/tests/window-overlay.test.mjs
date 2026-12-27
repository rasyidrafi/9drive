import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { watchWindowOverlay } from '../src/layouts/window-overlay.ts'

test('installed title bar responds to available space, overlay toggle and teardown', () => {
  let width = 1200
  const overlay = Object.assign(new EventTarget(), { visible: true, getTitlebarAreaRect: () => ({ width }) })
  const root = { dataset: {} }
  const stop = watchWindowOverlay(overlay, root)
  assert.equal(root.dataset.titlebar, 'wide')
  width = 670
  overlay.dispatchEvent(new Event('geometrychange'))
  assert.equal(root.dataset.titlebar, 'split')
  width = 280
  overlay.dispatchEvent(new Event('geometrychange'))
  assert.equal(root.dataset.titlebar, 'narrow')
  overlay.visible = false
  overlay.dispatchEvent(new Event('geometrychange'))
  assert.equal(root.dataset.titlebar, undefined)
  stop()
  overlay.visible = true
  overlay.dispatchEvent(new Event('geometrychange'))
  assert.equal(root.dataset.titlebar, undefined)
})
