import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('removing a preview restores the opener, the timeline, or the surviving tab', async () => {
  process.env.NODE_ENV = 'development'
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    Node: dom.window.Node, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })
  const { act, createElement: h, useRef } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('#root'))
  const vite = await createServer({ configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  onTestFinished(async () => { await act(async () => root.unmount()); await vite.close(); dom.window.close() })
  const { useGalleryTimelineFocus } = await vite.ssrLoadModule('/src/modules/gallery/gallery-timeline-focus.ts')
  const { indexTimeline, timelineLayout, timelineMetrics, timelineRowCounts } = await vite.ssrLoadModule('/src/lib/gallery-virtualization.ts')

  function Timeline({ ids, fallbackFocus }) {
    const canvas = useRef(null)
    const data = indexTimeline(ids.map(id => ({ id, mimeType: 'image/jpeg' })), {
      dates: () => ({ day: '2026-01-01', label: 'January 1' }), cache: new WeakMap(),
    })
    const metrics = timelineMetrics({ width: 1000, viewportWidth: 1000, compact: false })
    const layout = timelineLayout(data, { metrics, rowCounts: timelineRowCounts(data.days, metrics.columns) })
    const focus = useGalleryTimelineFocus(canvas, { data, layout, fallbackFocus, height: 600, measure() {} })
    return h('section', { ref: canvas, tabIndex: -1, onFocusCapture: focus.onFocusCapture, onBlurCapture: focus.onBlurCapture },
      ids.map((id, index) => h('div', { key: id, 'data-gallery-index': index },
        h('button', { id, 'data-gallery-id': id, 'data-gallery-control': 'open', onClick: () => focus.openPreview(id) }, id))),
      focus.preview && h('button', { id: 'preview', ref: node => node?.focus(), onClick: () => focus.setPreviewId('other') }, 'Next'))
  }
  function Gallery({ ids }) {
    const fallbackFocus = useRef(null)
    return h('main', null, h('button', { ref: fallbackFocus, id: 'tab' }, 'Gallery'),
      ids.length ? h(Timeline, { ids, fallbackFocus }) : null)
  }

  window.scrollBy = () => {}
  const render = ids => act(async () => root.render(h(Gallery, { ids })))
  const click = id => act(async () => document.getElementById(id).click())
  await render(['opener', 'other'])
  await click('opener')
  await click('preview')
  await render(['opener'])
  assert.equal(document.activeElement.id, 'opener')
  assert.ok(document.getElementById('preview') === null)

  await render(['opener', 'other'])
  await click('opener')
  await render(['other'])
  assert.ok(document.activeElement === document.querySelector('section'))

  await click('other')
  await render([])
  assert.equal(document.activeElement.id, 'tab')
})
