import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('history switches between thumbnail jobs and face thumbnails', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })
  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MemoryRouter } = await import('react-router')
  const vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { MediaHistory } = await vite.ssrLoadModule('/src/modules/settings/media-settings-history.tsx')
  const { MediaProcessing } = await vite.ssrLoadModule('/src/modules/settings/media-settings.tsx')
  const calls = []
  let holdJobs = null
  let holdFaces = null
  globalThis.fetch = async input => {
    const url = new URL(String(input), 'https://9drive.test')
    calls.push(url.pathname)
    if (url.pathname.endsWith('/overview')) return new Promise(() => {})
    if (url.pathname.endsWith('/face-thumbnails')) {
      if (holdFaces) await holdFaces
      return Response.json({ total: 1, thumbnails: [{ faceId: 'face-1', personName: 'Ada', fileName: 'portrait.jpg', sizeBytes: '100', completedAt: '2026-01-01T00:00:00Z' }] })
    }
    if (holdJobs) await holdJobs
    return Response.json({ jobs: [], total: 0, page: 1, counts: {} })
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(MediaHistory, { active: true }))))
    await act(async () => {})
    const selects = container.querySelectorAll('select')
    assert.equal(selects[0].value, 'thumbnails')
    assert.match(container.textContent, /No thumbnail jobs yet/)
    assert.ok(!calls.some(path => path.endsWith('/face-thumbnails')))
    await act(async () => { selects[0].value = 'faces'; selects[0].dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => {})
    assert.match(container.textContent, /portrait\.jpg/)
    assert.doesNotMatch(container.textContent, /No thumbnail jobs yet/)
    assert.ok(selects[1].disabled && selects[2].disabled)
    assert.ok(container.querySelector('[aria-label="Thumbnail history pages"]') === null)
    await act(async () => { selects[0].value = 'thumbnails'; selects[0].dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => {})
    assert.match(container.textContent, /No thumbnail jobs yet/)
    assert.doesNotMatch(container.textContent, /portrait\.jpg/)
    assert.ok(!selects[1].disabled && !selects[2].disabled)

    let releaseJobs
    holdJobs = new Promise(resolve => { releaseJobs = resolve })
    await act(async () => root.render(createElement(MemoryRouter, { key: 'processing', initialEntries: ['/settings#processing-history'] }, createElement(MediaProcessing))))
    assert.equal(container.querySelector('select').value, 'thumbnails')
    assert.match(container.textContent, /Loading thumbnail history/)
    assert.doesNotMatch(container.textContent, /No thumbnail jobs yet/)
    await act(async () => { releaseJobs(); await holdJobs })
    holdJobs = null
    assert.match(container.textContent, /No thumbnail jobs yet/)
    const view = container.querySelector('select')
    let releaseFaces
    holdFaces = new Promise(resolve => { releaseFaces = resolve })
    await act(async () => { view.value = 'faces'; view.dispatchEvent(new Event('change', { bubbles: true })) })
    assert.match(container.textContent, /Loading face thumbnails/)
    await act(async () => { releaseFaces(); await holdFaces })
    holdFaces = null
    assert.match(container.textContent, /portrait\.jpg/)
    const tab = name => [...container.querySelectorAll('nav[aria-label="Thumbnails"] a')].find(link => link.textContent.trim() === name)
    await act(async () => tab('Settings').click())
    await act(async () => tab('History').click())
    assert.equal(container.querySelector('select').value, 'faces')
    assert.match(container.textContent, /portrait\.jpg/)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await vite.close()
    dom.window.close()
  }
})
