import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, act, createElement, createRoot, renderToStaticMarkup, createMemoryRouter, RouterProvider
beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<div id="root"></div>', { url: 'https://example.test/people' })
  dom.window.requestAnimationFrame = callback => dom.window.setTimeout(callback, 0)
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    Event: dom.window.Event,
    KeyboardEvent: dom.window.KeyboardEvent,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
  })
  ;({ act, createElement } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ renderToStaticMarkup } = await import('react-dom/server'))
  ;({ createMemoryRouter, RouterProvider } = await import('react-router'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@file-image-tasks': fileURLToPath(new URL('../../src/modules/ai/file-image-tasks.tsx', import.meta.url)), '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
afterAll(async () => {
  await vite?.close()
  dom?.window.close()
})

const ada = { id: 'person-1', kind: 'identity', identityId: 'person-1', clusterIds: ['cluster-a', 'cluster-s'], profileIds: ['model-a', 'model-s'],
  name: 'Ada', provisional: false, hidden: false, coverId: null, manualCover: false, photoCount: 3 }
const baseStatus = {
  enabled: true, indexing: true, revision: 3, pending: 2, pendingIndex: 0, failed: 0, processed: 8,
  review: 4, lastSyncAt: null, workerAvailable: true, healthy: true, canUndo: true, undoConflict: null,
  history: [{ kind: 'rename', createdAt: '2026-06-01T00:00:00Z' }], mergeQuestions: [],
}

function mockPeopleFetch(status = baseStatus, detailFaces = [], ignoredTotal = 0, listedFaces = [], peopleTotal = 1) {
  const searches = []
  const requests = []
  const faceRequests = []
  spyOn(globalThis, 'fetch').mockImplementation(async (input, options = {}) => {
    const url = String(input)
    requests.push(url)
    if (url.endsWith('/access')) return Response.json({ enabled: status.enabled, indexing: status.indexing })
    if (url.includes('/status')) return Response.json(status)
    if (url.endsWith('/profiles')) return Response.json({ profiles: ['a', 's'].map(model => ({ id: `model-${model}`, task: 'face.analysis',
      label: `Face ${model.toUpperCase()}`, modelId: model, modelRevision: 'revision-1', dimension: 512, peoplePolicy: 'grouping',
      video: false, approved: model === 's', disposition: model === 'a' ? 'archived' : 'available', results: 1, clusters: 1 })) })
    if (url.includes('/people/search')) {
      searches.push(JSON.parse(String(options.body)))
      return Response.json({ items: [ada], total: peopleTotal, revision: 3 })
    }
    if (url.includes('/availability')) return Response.json({ available: true })
    if (url.includes('/preview-token')) return Response.json({ path: '/preview' })
    if (url.includes('/faces')) {
      const parsed = new URL(url, 'https://example.test')
      const person = parsed.searchParams.has('personId')
      const files = [...new Set(detailFaces.map(face => face.fileId))].map(id => ({ id, name: `${id}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-01-01T00:00:00Z' }))
      const frames = parsed.searchParams.get('frames') === '1'
      const view = parsed.searchParams.get('view')
      const offset = Number(parsed.searchParams.get('offset') ?? 0)
      faceRequests.push({ view, profileId: parsed.searchParams.get('profileId'), offset, frames })
      const items = person ? detailFaces : view === 'ignored' ? listedFaces : []
      const total = person ? (frames ? detailFaces.length : files.length) : view === 'ignored' ? Math.max(ignoredTotal, listedFaces.length) : 0
      return Response.json({ items, ...(person ? { files } : {}), total, frameTotal: detailFaces.length, revision: 3, person: person ? ada : null })
    }
    return Response.json({ items: [ada], total: peopleTotal, revision: 3 })
  })
  return { searches, requests, faceRequests }
}

async function renderPage(path = '/people') {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  const router = createMemoryRouter([{
    path: '*',
    element: createElement(PeoplePage),
  }], { initialEntries: [path] })
  onTestFinished(async () => {
    await act(async () => root.unmount())
    router.dispose()
    host.remove()
  })
  await act(async () => root.render(createElement(RouterProvider, { router })))
  return { root, router, window: dom.window, document: dom.window.document }
}

const clickButton = async (document, label) => {
  const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
  assert.ok(button, `Missing button: ${label}`)
  await act(async () => button.click())
}

async function waitFor(predicate, message) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  }
  assert.fail(message)
}

test('header search, refresh and tab bar keep one stable geometry across all four views', async () => {
  const { searches } = mockPeopleFetch()
  const { window, document } = await renderPage()

  const header = document.querySelector('header.folio-hero')
  assert.ok(header)
  assert.equal(header.querySelector('h1.folio-title').textContent, 'People')
  const headerActions = header.querySelector('.folio-actions > .people-header-actions')
  assert.ok(headerActions)
  const refresh = headerActions.querySelector('button[aria-label="Refresh people"]')
  assert.ok(refresh)
  const search = headerActions.querySelector('.people-search')
  assert.ok(search)
  assert.ok(search.compareDocumentPosition(refresh) & window.Node.DOCUMENT_POSITION_FOLLOWING)

  const searchInput = search.querySelector('input[aria-label="Search people by name"]')
  assert.equal(searchInput.getAttribute('placeholder'), 'Search by name')
  assert.equal(searchInput.maxLength, 191)

  const tabBar = header.nextElementSibling
  assert.ok(tabBar?.classList.contains('people-tab-bar'), 'tab bar directly follows header even with status banners and history')
  assert.ok(document.body.textContent.includes('Grouping faces… 2 faces pending'))
  const filters = document.querySelector('[aria-label="Face model filters"]')
  const pending = [...document.querySelectorAll('[role="status"]')].find((item) => item.textContent.includes('Grouping faces…'))
  assert.ok(filters && pending && filters.parentElement === pending.parentElement, 'grouping status shares the filter row')
  assert.ok(pending.classList.contains('sm:ml-auto'), 'grouping status aligns to the right on wider screens')
  assert.ok(!pending.classList.contains('border') && !pending.classList.contains('bg-surface'), 'grouping status is not a card')
  const modelOptions = [...filters.querySelectorAll('select')][1].querySelectorAll('option')
  assert.deepEqual([...modelOptions].map(option => option.textContent), ['All models', 'Face A', 'Face S'])
  assert.deepEqual([...modelOptions].map(option => option.value), ['', 'model-a', 'model-s'])
  const badges = document.querySelector('[aria-label="Face models"]')
  assert.ok(badges)
  assert.deepEqual([...badges.children].map(badge => badge.textContent), ['Face A', 'Face S'])
  assert.doesNotMatch(document.body.textContent, /People history|Undo latest change/)

  const tabLabels = () => [...tabBar.querySelectorAll('.people-tabs button')].map((button) => button.textContent)
  assert.deepEqual(tabLabels(), ['People', 'Review (4)', 'Unassigned', 'Ignored'])
  assert.ok(tabBar.querySelector('.people-tab-options button[aria-label], .people-tab-options button'))
  assert.equal(tabBar.querySelector('.people-tab-options button').textContent, 'Hidden people')

  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setValue.call(searchInput, 'Ada')
    searchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  assert.equal(searchInput.value, 'Ada')
  assert.ok(searchInput.closest('.people-search'))
  await waitFor(() => searches.some((body) => body.q === 'Ada'),
    `name query searches the people endpoint: ${JSON.stringify(searches)}`)
  const searchesBeforeFaceTabs = searches.length

  await clickButton(document, 'Review (4)')
  assert.ok(document.querySelector('header.folio-hero') === header, 'header stays mounted')
  assert.ok(header.nextElementSibling === tabBar, 'tab bar stays directly below header')
  assert.doesNotMatch(document.body.textContent, /Select a face to compare suggested albums/)
  assert.ok(document.querySelector('.people-search') === null, 'search is hidden')
  assert.ok(header.querySelector('.people-header-actions > button[aria-label="Refresh people"]'))
  assert.ok(header.querySelector('.people-header-actions'))
  assert.deepEqual([...tabBar.querySelectorAll('.people-tabs button')].map((b) => b.getAttribute('aria-pressed')), ['false', 'true', 'false', 'false'])
  assert.equal(tabBar.querySelector('.people-tabs button[aria-current="page"]').textContent, 'Review (4)')
  assert.ok(tabBar.querySelector('.people-tab-options button') === null, 'hidden toggle is People-only')

  await clickButton(document, 'Unassigned')
  assert.ok(document.querySelector('header.folio-hero') === header, 'header stays mounted')
  assert.ok(header.nextElementSibling === tabBar, 'tab bar stays directly below header')
  assert.ok(document.querySelector('.people-search') === null, 'search is hidden')
  assert.doesNotMatch(document.body.textContent, /These faces haven’t been assigned to a person yet/)
  assert.ok(header.querySelector('.people-header-actions > button[aria-label="Refresh people"]'))
  assert.equal(tabBar.querySelector('.people-tabs button[aria-current="page"]').textContent, 'Unassigned')
  assert.equal(searches.length, searchesBeforeFaceTabs, 'face tabs do not issue name searches')

  await clickButton(document, 'Ignored')
  assert.ok(document.querySelector('header.folio-hero') === header, 'header stays mounted')
  assert.ok(header.nextElementSibling === tabBar, 'tab bar stays directly below header')
  assert.equal(tabBar.querySelector('.people-tabs button[aria-current="page"]').textContent, 'Ignored')
  assert.deepEqual([...tabBar.querySelectorAll('.people-tabs button')].map((b) => b.getAttribute('aria-pressed')), ['false', 'false', 'false', 'true'])
  assert.ok(tabBar.querySelector('.people-tab-options button') === null, 'hidden toggle is People-only')
  assert.ok(header.querySelector('.people-header-actions > button[aria-label="Refresh people"]'))
  assert.equal(searches.length, searchesBeforeFaceTabs, 'ignored faces do not issue name searches')

  await clickButton(document, 'People')
  assert.ok(header.nextElementSibling === tabBar, 'tab bar stays directly below header')
  const restoredSearch = header.querySelector('input[aria-label="Search people by name"]')
  assert.ok(restoredSearch)
  assert.equal(restoredSearch.value, 'Ada')
  const clearButton = header.querySelector('button[aria-label="Clear people search"]')
  assert.ok(clearButton)
  await act(async () => clearButton.click())
  assert.equal(restoredSearch.value, '')
  assert.ok(document.activeElement === restoredSearch, 'focus returns to search')
})

test('ignored view keeps its model filter, paginates, refreshes and follows browser history', async () => {
  const { faceRequests } = mockPeopleFetch(baseStatus, [], 81)
  const { document, router } = await renderPage('/people?view=ignored&profileId=model-a')
  await waitFor(() => faceRequests.some(request => request.view === 'ignored' && request.profileId === 'model-a'),
    'ignored list requests the selected face model')

  const tabBar = document.querySelector('.people-tab-bar')
  assert.equal(tabBar.querySelector('.people-tabs button[aria-current="page"]').textContent, 'Ignored')
  await waitFor(() => document.querySelectorAll('[aria-label="Face model filters"] select').length === 1,
    'model filter appears after profiles load')
  const selects = document.querySelectorAll('[aria-label="Face model filters"] select')
  const modelSelect = selects[0]
  assert.equal(modelSelect.value, 'model-a')
  const setSelectValue = Object.getOwnPropertyDescriptor(dom.window.HTMLSelectElement.prototype, 'value').set
  await act(async () => {
    setSelectValue.call(modelSelect, 'model-s')
    modelSelect.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })
  await waitFor(() => faceRequests.some(request => request.view === 'ignored' && request.profileId === 'model-s'),
    'changing model filters reloads ignored faces')
  assert.equal(router.state.location.search, '?view=ignored&profileId=model-s')

  await clickButton(document, 'Next')
  await waitFor(() => faceRequests.some(request => request.view === 'ignored' && request.profileId === 'model-s' && request.offset === 40),
    'ignored list requests the next page')
  const beforeRefresh = faceRequests.filter(request => request.view === 'ignored').length
  await act(async () => document.querySelector('button[aria-label="Refresh people"]').click())
  await waitFor(() => faceRequests.filter(request => request.view === 'ignored').length > beforeRefresh,
    'refresh reloads the ignored list')

  await clickButton(document, 'Unassigned')
  assert.equal(router.state.location.search, '?view=unassigned&profileId=model-s')
  await clickButton(document, 'Ignored')
  assert.equal(router.state.location.search, '?view=ignored&profileId=model-s')
  await act(async () => { await router.navigate(-1) })
  assert.equal(router.state.location.search, '?view=unassigned&profileId=model-s')
  await act(async () => { await router.navigate(-1) })
  assert.equal(router.state.location.search, '?view=ignored&profileId=model-s')
  await act(async () => { await router.navigate(-1) })
  assert.equal(router.state.location.search, '?view=ignored&profileId=model-a')
  assert.equal(document.querySelectorAll('[aria-label="Face model filters"] select')[0].value, 'model-a')
})

test('ignored selection offers restore and clears when navigation changes the view scope', async () => {
  const ignored = { id: 'ignored-face', fileId: 'ignored-file', profileId: 'model-a', personId: null, confirmed: false,
    suggestion: null, alternative: null, skipped: false, ignored: true, date: '2026-01-01T00:00:00Z', slot: 0 }
  mockPeopleFetch(baseStatus, [], 1, [ignored])
  const { document } = await renderPage('/people?view=ignored')
  await waitFor(() => document.querySelector('[data-face="ignored-face"]') !== null,
    'ignored face appears in the grid')
  const selection = document.querySelector('[aria-label="Face selection"]')
  const grid = document.querySelector('[aria-label="Ignored faces"]')
  assert.ok(selection?.classList.contains('people-face-selection'))
  const styles = await readFile(fileURLToPath(new URL('../../src/modules/ai/people/people.css', import.meta.url)), 'utf8')
  assert.match(styles, /\.folio-selection\.people-face-selection\s*\{[^}]*margin-block-end:\s*16px/s)
  assert.ok(grid && selection.nextElementSibling === grid, 'selection bar directly precedes the face grid')
  assert.match(document.body.textContent, /These faces are excluded from automatic grouping and matching/)

  const checkbox = document.querySelector('input[aria-label^="Select face"]')
  await act(async () => checkbox.click())
  assert.match(document.body.textContent, /1 face selected/)
  assert.ok([...document.querySelectorAll('button')].some(button => button.textContent.includes('Restore faces')))

  await clickButton(document, 'Unassigned')
  assert.doesNotMatch(document.body.textContent, /1 face selected/)
  assert.ok(![...document.querySelectorAll('button')].some(button => button.textContent.includes('Restore faces')))
})

test('Back from a person reuses the filtered page and restores the opener’s scroll and focus', async () => {
  const { searches, requests } = mockPeopleFetch(baseStatus, [], 0, [], 81)
  const { document, router, window } = await renderPage('/people?profileId=model-a')
  const search = document.querySelector('input[aria-label="Search people by name"]')
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setValue.call(search, 'Ada')
    search.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await waitFor(() => searches.some(body => body.q === 'Ada'), 'search request reached the fixture')
  await clickButton(document, 'Next')
  await waitFor(() => document.querySelector('[aria-label="People pages"]').textContent.includes('Page 2 of 3'), 'page 2 is visible')
  const readCount = requests.length

  const card = () => document.querySelector('button[data-person-card="identity:person-1"]')
  const originalScroll = Object.getOwnPropertyDescriptor(window, 'scrollY')
  let scrollY = 1450
  let cardDocumentY = 1675
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => scrollY })
  onTestFinished(() => Object.defineProperty(window, 'scrollY', originalScroll))
  spyOn(window, 'scrollTo').mockImplementation(({ top }) => { scrollY = top })
  const getRect = window.HTMLElement.prototype.getBoundingClientRect
  spyOn(window.HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function () {
    return this.dataset.personCard ? new window.DOMRect(0, cardDocumentY - scrollY, 150, 200) : getRect.call(this)
  })

  const backActions = [() => clickButton(document, 'Back to people'), () => act(async () => { await router.navigate(-1) })]
  for (const [index, back] of backActions.entries()) {
    await act(async () => card().click())
    assert.equal(router.state.location.search, '?profileId=model-a&identityId=person-1')
    assert.ok(card() === null)
    scrollY = 0
    if (index === 1) cardDocumentY += 75
    await back()
    assert.equal(router.state.location.search, '?profileId=model-a')
    assert.equal(document.querySelector('input[aria-label="Search people by name"]').value, 'Ada')
    assert.match(document.querySelector('[aria-label="People pages"]').textContent, /Page 2 of 3/)
    assert.ok(document.activeElement === card(), 'focus returns to the opened person')
    assert.equal(window.scrollY, cardDocumentY - 225, 'the same card returns to the same viewport position')
    assert.ok(!requests.slice(readCount).some(url => url.includes('/people/search')), 'returning does not reload the People list')
  }
  await act(async () => document.querySelector('button[aria-label="Refresh people"]').click())
  await waitFor(() => requests.slice(readCount).some(url => url.includes('/people/search')), 'explicit refresh still reloads the list')
})

test('person detail uses folder-style navigation and an album header', async () => {
  const { requests } = mockPeopleFetch({ ...baseStatus, failed: 1 })
  const { document } = await renderPage()
  assert.match(document.body.textContent, /People processing failed for 1 item/)
  const card = document.querySelector('button[aria-label="View Ada: 3 files"]')
  assert.ok(card)
  await act(async () => card.click())
  assert.doesNotMatch(document.body.textContent, /People processing failed for 1 item/)

  assert.ok(document.querySelector('header.folio-hero') === null, 'People overview heading is hidden')
  const back = document.querySelector('nav.folio-path button')
  assert.equal(back?.textContent.trim(), 'Back to people')
  assert.ok(document.querySelector('.people-search') === null, 'search is hidden')
  const title = document.querySelector('h1#people-detail-title')
  assert.equal(title.textContent, 'Ada')
  assert.ok(title.closest('header').querySelector('.rounded-full'), 'album has an avatar')
  assert.ok(title.closest('header').querySelector('button[aria-label="Rename person"]'))
  const albumTabs = document.querySelector('[aria-label="Album view"]')
  assert.deepEqual([...albumTabs.querySelectorAll('button')].map(button => button.textContent), ['Media (3)', 'Face frames (0)'])
  assert.deepEqual([...albumTabs.querySelectorAll('button')].map(button => button.getAttribute('aria-pressed')), ['true', 'false'])
  assert.doesNotMatch(document.body.textContent, /People history|Undo latest change/)
  const refresh = document.querySelector('button[aria-label="Refresh people"]')
  assert.ok(refresh && back.closest('nav').parentElement === refresh.parentElement.parentElement, 'refresh shares the back navigation row')
  assert.doesNotMatch(document.body.textContent, /Grouping faces…/)
  assert.ok(requests.some(url => url.includes('view=identity') && url.includes('personId=person-1')))
  assert.ok(document.querySelector('.people-tab-bar') === null, 'detail hides the tab bar')

  await clickButton(document, 'Back to people')
  assert.match(document.body.textContent, /People processing failed for 1 item/)
  const header = document.querySelector('header.folio-hero')
  assert.equal(header.querySelector('h1.folio-title').textContent, 'People')
  assert.ok(header.querySelector('input[aria-label="Search people by name"]'))
  assert.ok(document.querySelector('.people-tab-bar'))
  await clickButton(document, 'Review (4)')
  assert.doesNotMatch(document.body.textContent, /People processing failed for 1 item/)
})

test('person detail defaults to media and frame selection does not prevent opening the source', async () => {
  const detailFaces = [
    { id: 'face-1', fileId: 'file-1', fileIndex: 0, profileId: 'model-a', personId: 'cluster-a', confirmed: true, suggestion: null, alternative: null, skipped: false, date: '2026-01-01T00:00:00Z', slot: 0 },
    { id: 'face-2', fileId: 'file-1', fileIndex: 0, profileId: 'model-s', personId: 'cluster-s', confirmed: true, suggestion: null, alternative: null, skipped: false, date: '2026-01-01T00:00:00Z', slot: 1 },
    { id: 'face-3', fileId: 'file-2', fileIndex: 1, profileId: 'model-a', personId: 'cluster-a', confirmed: true, suggestion: null, alternative: null, skipped: false, date: '2026-01-02T00:00:00Z', slot: 0 },
  ]
  const { requests } = mockPeopleFetch(baseStatus, detailFaces)
  const { document } = await renderPage('/people?identityId=person-1')
  assert.equal(document.querySelectorAll('button[data-photo]').length, 2)
  assert.ok(!requests.some(url => url.includes('/availability')))
  await clickButton(document, 'Face frames (3)')
  const grid = document.querySelector('[aria-label="Face frames"]')
  assert.ok(grid)
  const selection = document.querySelector('[aria-label="Face frame selection"]')
  assert.ok(selection?.classList.contains('people-face-selection'))
  assert.ok(grid.classList.contains('people-face-frame-grid'))
  assert.ok(selection.nextElementSibling === grid, 'selection bar directly precedes the frame grid')
  assert.deepEqual([...grid.querySelectorAll('[data-frame]')].map(button => button.dataset.frame), ['face-1', 'face-2', 'face-3'])
  assert.equal(grid.querySelectorAll('input[type="checkbox"]').length, 3)
  assert.match(grid.querySelector('input').getAttribute('aria-label'), /Select face frame in file-1.jpg/)
  const checkboxes = grid.querySelectorAll('input[type="checkbox"]')
  await act(async () => checkboxes[0].click())
  assert.equal(checkboxes[0].checked, true)
  assert.match(document.querySelector('[aria-label="Face frame selection"]').textContent, /1 selected/)
  await act(async () => grid.querySelector('[data-frame="face-2"]').click())
  assert.equal(checkboxes[1].checked, false)
  assert.ok(document.querySelector('dialog.media-viewer'))
  assert.ok(requests.some(url => url.includes('/file-1/availability')))
  await act(async () => document.querySelector('dialog.media-viewer button[aria-label="Close preview"]').click())
  assert.equal(checkboxes[0].checked, true)
})

test('an identity deep link opens by ID and can switch to archived local model groups', async () => {
  const { requests } = mockPeopleFetch()
  const { document } = await renderPage('/people?identityId=person-1')
  assert.equal(document.querySelector('#people-detail-title').textContent, 'Ada')
  await act(async () => document.querySelector('button[aria-label="Person actions"]').click())
  await clickButton(document, 'Browse group: Face A')
  assert.ok(requests.some(url => url.includes('mode=byProfile&profileId=model-a')))
  assert.ok(document.querySelector('#people-detail-title') === null)
})

for (const detail of [false, true]) test(`cold People ${detail ? 'album' : 'list'} keeps one skeleton until the route data is ready`, async () => {
  const { PeopleRoute } = await vite.ssrLoadModule('/src/modules/ai/people-extension.tsx')
  const { Suspense, useState } = await import('react')
  const { Outlet } = await import('react-router')
  const status = Promise.withResolvers()
  const profiles = Promise.withResolvers()
  const content = Promise.withResolvers()
  const calls = []
  spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/access')) return Response.json({ enabled: true, indexing: true })
    if (url.endsWith('/status')) return status.promise
    if (url.endsWith('/profiles')) return profiles.promise
    return content.promise
  })

  let changeAccess
  function Layout() {
    const [state, setState] = useState('checking')
    changeAccess = setState
    return createElement(Suspense, { fallback: createElement('div', { 'data-outer-fallback': true }) },
      createElement(Outlet, { context: { peopleAccess: { state } } }))
  }
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  const router = createMemoryRouter([{ element: createElement(Layout), children: [
    { path: '/people', element: createElement(PeopleRoute) },
  ] }], { initialEntries: [detail ? '/people?identityId=person-1' : '/people'] })
  const outerFallbacks = []
  const observer = new dom.window.MutationObserver(records => {
    for (const record of records) {
      for (const added of record.addedNodes) {
        if (added instanceof dom.window.Element && (added.matches('[data-outer-fallback]') || added.querySelector('[data-outer-fallback]'))) {
          outerFallbacks.push(true)
        }
      }
    }
  })
  observer.observe(host, { childList: true, subtree: true })
  onTestFinished(async () => {
    observer.disconnect()
    await act(async () => root.unmount())
    router.dispose()
    host.remove()
  })

  await act(async () => root.render(createElement(RouterProvider, { router })))
  const placeholder = host.querySelector('.skeleton[role="status"]')
  assert.ok(placeholder)
  assert.match(placeholder.textContent, detail ? /Loading person details/ : /Loading people/)
  const assertStillLoading = () => {
    assert.ok(host.querySelector('.skeleton[role="status"]') === placeholder, 'same skeleton stays mounted')
    assert.equal(host.querySelectorAll('.skeleton[role="status"]').length, 1)
    assert.ok(host.querySelector('[data-person-card], #people-detail-title') === null)
  }
  assertStillLoading()
  await act(async () => changeAccess('available'))
  await waitFor(() => calls.some(url => url.endsWith('/status')), 'the lazy route starts its status request')
  assertStillLoading()
  const endpoint = detail ? '/faces?' : '/people?'
  await waitFor(() => calls.some(url => url.includes(endpoint)), 'the first collection request is pending while health is blocked')
  await act(async () => status.resolve(Response.json(baseStatus)))
  assertStillLoading()
  await act(async () => content.resolve(Response.json(detail
    ? { items: [], files: [], total: 0, frameTotal: 0, revision: 3, person: ada }
    : { items: [ada], total: 1, revision: 3 })))
  assertStillLoading()
  await act(async () => profiles.resolve(Response.json({ profiles: [] })))
  assert.ok(host.querySelector(detail ? '#people-detail-title' : '[data-person-card]'))
  assert.ok(host.querySelector('.skeleton[role="status"]') === null)
  assert.deepEqual(outerFallbacks, [], 'the route never flashes the app-wide lazy fallback')
})

test('people loading skeleton reserves matching header and tab bar geometry', async () => {
  const { PeopleLoading } = await vite.ssrLoadModule('/src/modules/ai/people/loading.tsx')
  const html = renderToStaticMarkup(createElement(PeopleLoading))
  assert.match(html, /class="people-page"/)
  assert.match(html, /class="people-header-actions"/)
  assert.match(html, /class="people-tab-bar"/)
  assert.match(html, /class="people-tabs"/)
  assert.match(html, /class="people-tab-options"/)
  assert.equal(html.match(/h-\[42px\]/g)?.length, 4)
})

afterEach(() => mock.restore())
