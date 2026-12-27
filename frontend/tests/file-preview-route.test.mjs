import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { driveFilesPath } from '../src/lib/drive-listing.ts'

process.env.NODE_ENV = 'development'
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')
const { MemoryRouter, useLocation, useNavigate } = await import('react-router')
const { useFilePreviewRoute } = await import('../src/lib/use-file-preview-route.ts')

async function mount(initialEntries) {
  const dom = new JSDOM('<main></main>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.querySelector('main'))
  onTestFinished(async () => { await act(() => root.unmount()); dom.window.close() })
  const view = {}
  function Probe() {
    Object.assign(view, useFilePreviewRoute(), { location: useLocation(), navigate: useNavigate() })
    return null
  }
  await act(() => root.render(createElement(MemoryRouter, { initialEntries }, createElement(Probe))))
  return view
}

test('preview uses one history entry and leaves the folder and filters intact', async () => {
  const view = await mount(['/search?folderId=parent&q=sunset#results'])
  await act(() => view.selectPreview('first'))
  assert.equal(view.location.search, '?folderId=parent&q=sunset&fileId=first')
  assert.equal(view.location.hash, '#results')
  assert.equal(driveFilesPath(new URLSearchParams(view.location.search)), '/files?folderId=parent&q=sunset')
  await act(() => view.selectPreview('next'))
  await act(() => view.navigate(-1))
  assert.equal(view.previewId, null)
  await act(() => view.navigate(1))
  assert.equal(view.previewId, 'next')
  await act(() => view.selectPreview(null))
  assert.equal(view.location.search, '?folderId=parent&q=sunset')
})

test('closing a direct preview link stays in the listing instead of leaving the page', async () => {
  const view = await mount(['/settings', '/all-files?fileId=photo'])
  assert.equal(view.previewId, 'photo')
  await act(() => view.selectPreview('other'))
  await act(() => view.selectPreview(null))
  assert.equal(view.location.pathname, '/all-files')
  assert.equal(view.location.search, '')
  await act(() => view.navigate(-1))
  assert.equal(view.location.pathname, '/settings')
})
