import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { JSDOM } from 'jsdom'

process.env.NODE_ENV = 'development'
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, useLocation } = await import('react-router')
const { useFilePreview } = await import('../src/modules/files/preview.ts')
const { mapFile } = await import('../src/modules/files/mapping.ts')

async function mount(overrides = {}) {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.querySelector('main'))
  onTestFinished(async () => { await act(() => root.unmount()); dom.window.close() })
  const view = { notices: [], retries: 0 }
  let options = { files: [], pagePath: '/files?folderId=parent', hasNextCursor: false, numbered: false,
    starredOnly: false, stars: null, loadingFiles: false, filesError: undefined,
    reloadFiles: () => { view.retries++ }, loadMore: () => {}, loadingMore: false, moreError: undefined,
    notify: message => view.notices.push(message), ...overrides }
  function Probe() {
    Object.assign(view, useFilePreview(options), { location: useLocation() })
    return null
  }
  const render = () => root.render(createElement(MemoryRouter, { initialEntries: ['/all-files?folderId=parent&fileId=missing'] }, createElement(Probe)))
  await act(render)
  view.update = async next => { options = { ...options, ...next }; await act(render) }
  return view
}

test('unresolved direct link stays open with a retry and preserves the folder on close', async () => {
  const view = await mount()
  assert.equal(view.unavailable, true)
  assert.equal(view.unavailableError, false)
  assert.equal(view.location.search, '?folderId=parent&fileId=missing')
  await act(() => view.retryUnavailable())
  assert.equal(view.retries, 1)
  await act(() => view.closePreview())
  assert.equal(view.location.search, '?folderId=parent')
  assert.deepEqual(view.notices, [])
})

test('listing failure is distinguished from a missing file', async () => {
  const view = await mount({ filesError: 'Network error' })
  assert.equal(view.unavailable, true)
  assert.equal(view.unavailableError, true)
  await act(() => view.retryUnavailable())
  assert.equal(view.retries, 1)
})

test('scoped linked lookup failure offers retry without another kind of request', async () => {
  const originalFetch = globalThis.fetch
  const paths = []
  globalThis.fetch = async input => {
    paths.push(String(input))
    if (paths.length === 1) throw new Error('offline')
    return Response.json({ files: [] })
  }
  onTestFinished(() => { globalThis.fetch = originalFetch })
  const view = await mount({ hasNextCursor: true })
  assert.equal(view.unavailable, true)
  assert.equal(view.unavailableError, true)
  assert.equal(paths.length, 1)
  assert.ok(paths[0].includes('folderId=parent&fileId=missing'))
  await act(async () => { view.retryUnavailable(); await new Promise(resolve => setTimeout(resolve, 0)) })
  assert.equal(paths.length, 2)
  assert.equal(view.unavailable, true)
  assert.equal(view.unavailableError, false)
})

test('a preview already resolved closes when it disappears from the listing', async () => {
  const view = await mount({ files: [{ id: 'missing', name: 'Document', mimeType: 'application/pdf' }] })
  assert.equal(view.unavailable, false)
  await view.update({ files: [] })
  assert.equal(view.location.search, '?folderId=parent')
  assert.equal(view.notices.length, 1)
})


test('file listing presentation routes a generic or misdeclared source to its effective media viewer', async () => {
  const file = mapFile({ id: 'missing', name: 'unknown.bin', mimeType: 'application/octet-stream',
    sizeBytes: '10', createdAt: '2026-01-01T00:00:00Z', thumbnailVersion: 'v1',
    presentation: { mimeType: 'video/mp4', outcome: 'PARTIAL', version: 'artifact-v1' } })
  const view = await mount({ files: [file] })
  assert.equal(file.mimeType, 'application/octet-stream')
  assert.equal(file.kind, 'doc')
  assert.equal(view.selectedKind, 'video')
  assert.equal(view.isMedia, true)
  assert.equal(view.mediaIndex, 0)
  assert.equal(view.media[0].presentation.version, 'artifact-v1')
  await view.update({ files: [{ ...file, mimeType: 'video/mp4',
    presentation: { mimeType: 'image/jpeg', outcome: 'REPAIRED', version: 'artifact-v2' } }] })
  assert.equal(view.selectedKind, 'image')
  assert.equal(view.isMedia, true)
})
