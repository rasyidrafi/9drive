import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'
import { parseSettingsHash } from '../src/modules/settings/navigation.ts'

test('history switches between thumbnail jobs and face thumbnails', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })
  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MemoryRouter } = await import('react-router')
  const vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@people-extension': fileURLToPath(new URL('../src/people-extension.ts', import.meta.url)) } },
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
      return Response.json({ total: 1, page: 1, thumbnails: [{ faceId: 'face-1', personName: 'Ada', fileName: 'portrait.jpg', sizeBytes: '100', completedAt: '2026-01-01T00:00:00Z' }] })
    }
    if (holdJobs) {
      await holdJobs
      return Response.json({ page: 1, total: 1, counts: { completed: 1 }, jobs: [{
        id: 'job-1', fileId: 'file-1', fileName: 'thumbnail-source.jpg', task: 'image.thumbnail', status: 'completed',
        attempt: 1, workerId: null, errorCode: null, updatedAt: '2026-01-01T00:00:00Z',
      }] })
    }
    return Response.json({ jobs: [], total: 0, page: 1, counts: {} })
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(MemoryRouter, null, createElement(MediaHistory, { active: true }))))
    await act(async () => {})
    let selects = container.querySelectorAll('select')
    assert.equal(selects[0].value, 'thumbnails')
    assert.match(container.textContent, /No thumbnail jobs yet/)
    assert.ok(!calls.some(path => path.endsWith('/face-thumbnails')))
    await act(async () => { selects[0].value = 'faces'; selects[0].dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => {})
    assert.match(container.textContent, /portrait\.jpg/)
    assert.doesNotMatch(container.textContent, /No thumbnail jobs yet/)
    assert.doesNotMatch(container.textContent, /Generated crops for detected faces/)
    selects = container.querySelectorAll('select')
    assert.equal(selects.length, 1)
    assert.equal(selects[0].value, 'faces')
    assert.doesNotMatch(container.textContent, /All types/)
    assert.doesNotMatch(container.textContent, /All statuses/)
    assert.match(container.textContent, /Face thumbnail/)
    assert.match(container.textContent, /Completed/)
    assert.ok(container.querySelector('[aria-label="Thumbnail history pages"]') === null)
    assert.match(container.querySelector('[aria-label="Face thumbnail pages"]').textContent, /1–1 of 1/)
    await act(async () => { selects[0].value = 'thumbnails'; selects[0].dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => {})
    assert.match(container.textContent, /No thumbnail jobs yet/)
    assert.doesNotMatch(container.textContent, /portrait\.jpg/)
    selects = container.querySelectorAll('select')
    assert.equal(selects.length, 3)
    assert.match(container.textContent, /All types/)
    assert.ok(!selects[1].disabled && !selects[2].disabled)

    let releaseJobs
    holdJobs = new Promise(resolve => { releaseJobs = resolve })
    await act(async () => root.render(createElement(MemoryRouter, { key: 'processing', initialEntries: ['/settings#processing-history'] }, createElement(MediaProcessing))))
    assert.equal(container.querySelector('select').value, 'thumbnails')
    assert.match(container.textContent, /Loading thumbnail history/)
    assert.doesNotMatch(container.textContent, /No thumbnail jobs yet/)
    assert.equal(container.querySelectorAll('.skeleton .settings-job-summary[data-layout="history"]').length, 3)
    const filters = container.querySelectorAll('.settings-job-filters select')
    assert.equal(filters.length, 3)
    assert.ok([...filters].every(select => select.dataset.variant === 'sm' && select.dataset.width === 'full'))
    await act(async () => { releaseJobs(); await holdJobs })
    holdJobs = null
    const thumbnailRow = container.querySelector('ul[aria-label="Thumbnail jobs"] details')
    assert.match(thumbnailRow.querySelector('summary.settings-job-summary').textContent, /thumbnail-source\.jpg/)
    assert.ok(!thumbnailRow.open)
    await act(async () => thumbnailRow.querySelector('summary').click())
    assert.ok(thumbnailRow.open)
    assert.match(thumbnailRow.querySelector('.settings-job-details').textContent, /Attempt/)
    assert.match(thumbnailRow.querySelector('.settings-job-details').textContent, /Regenerate thumbnail/)
    const view = container.querySelector('select')
    let releaseFaces
    holdFaces = new Promise(resolve => { releaseFaces = resolve })
    await act(async () => { view.value = 'faces'; view.dispatchEvent(new Event('change', { bubbles: true })) })
    assert.match(container.textContent, /Loading face thumbnails/)
    assert.equal(container.querySelectorAll('.skeleton .settings-job-summary[data-layout="history"]').length, 3)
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

test('processing tabs keep their subtab and do not refetch history on return', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })
  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { MemoryRouter, useLocation } = await import('react-router')
  const vite = await createServer({ configFile: false, envFile: false, resolve: { alias: [
    { find: '@admin-extension', replacement: fileURLToPath(new URL('../src/admin-extension.ts', import.meta.url)) },
    { find: '@people-extension', replacement: fileURLToPath(new URL('../src/people-extension.ts', import.meta.url)) },
    { find: '@', replacement: fileURLToPath(new URL('../src', import.meta.url)) },
  ] },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { ProcessingPanel } = await vite.ssrLoadModule('/src/modules/settings/administration.tsx')
  const calls = []
  const pageTwo = Promise.withResolvers()
  globalThis.fetch = async input => {
    const url = new URL(String(input), 'https://9drive.test')
    calls.push(url.pathname)
    if (url.pathname === '/system/media/jobs') return Response.json({ jobs: [], total: 0, page: 1, counts: {} })
    if (url.pathname === '/system/media/face-thumbnails') {
      const facePage = Number(url.searchParams.get('page') ?? 1)
      if (facePage === 2) await pageTwo.promise
      const face = facePage === 1
        ? { faceId: 'face-1', personName: 'Ada', fileName: 'portrait.jpg', sizeBytes: '100', completedAt: '2026-01-01T00:00:00Z' }
        : { faceId: 'face-2', personName: null, fileName: 'landscape.jpg', sizeBytes: '200', completedAt: '2026-01-02T00:00:00Z' }
      return Response.json({ total: 21, page: facePage, thumbnails: [face] })
    }
    return new Promise(() => {})
  }
  function Shell() {
    const { hash } = useLocation()
    const tab = parseSettingsHash(hash)?.tab ?? 'thumbnails'
    return createElement(ProcessingPanel, { tab, tabs: ['thumbnails', 'compression'], active: true })
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#processing-history'] }, createElement(Shell))))
    await act(async () => {})
    const jobsCalls = () => calls.filter(path => path === '/system/media/jobs').length
    assert.equal(jobsCalls(), 1)
    const mainTab = name => [...container.querySelectorAll('nav[aria-label="Processing"] a')].find(link => link.textContent.trim() === name)
    const subTab = name => [...container.querySelectorAll('nav[aria-label="Thumbnails"] a')].find(link => link.textContent.trim() === name)
    assert.equal(subTab('History').getAttribute('aria-current'), 'page')
    await act(async () => mainTab('Compression').click())
    await act(async () => {})
    assert.equal(mainTab('Compression').getAttribute('aria-current'), 'page')
    assert.ok(mainTab('Thumbnails').getAttribute('href').endsWith('#processing-history'))
    assert.equal(jobsCalls(), 1)
    await act(async () => mainTab('Thumbnails').click())
    await act(async () => {})
    assert.equal(subTab('History').getAttribute('aria-current'), 'page')
    assert.match(container.textContent, /No thumbnail jobs yet/)
    assert.equal(jobsCalls(), 1)
    const view = container.querySelector('select')
    await act(async () => { view.value = 'faces'; view.dispatchEvent(new Event('change', { bubbles: true })) })
    await act(async () => {})
    assert.match(container.textContent, /portrait\.jpg/)
    const pager = () => container.querySelector('[aria-label="Face thumbnail pages"]')
    const summary = () => pager().querySelector('[role="status"]').textContent
    assert.equal(summary(), '1–20 of 21 · Page 1 of 2')
    const next = [...pager().querySelectorAll('button')].find(button => button.textContent.trim() === 'Next')
    await act(async () => next.click())
    assert.equal(pager().getAttribute('aria-busy'), 'true')
    assert.ok(next.disabled)
    assert.match(container.textContent, /portrait\.jpg/)
    assert.equal(summary(), '1–20 of 21 · Page 1 of 2')
    await act(async () => pageTwo.resolve())
    assert.equal(pager().getAttribute('aria-busy'), null)
    assert.match(container.textContent, /landscape\.jpg/)
    assert.doesNotMatch(container.textContent, /portrait\.jpg/)
    assert.match(container.textContent, /Unnamed face/)
    assert.match(container.querySelector('[aria-label="Face thumbnail pages"]').textContent, /Page 2 of 2/)
    assert.equal(jobsCalls(), 1)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    await vite.close()
    dom.window.close()
  }
})
