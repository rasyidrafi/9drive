import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, act, createElement, createRoot, renderToStaticMarkup, MemoryRouter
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
  ;({ MemoryRouter } = await import('react-router'))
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

function mockPeopleFetch(status = baseStatus, detailFaces = []) {
  const searches = []
  const requests = []
  spyOn(globalThis, 'fetch').mockImplementation(async (input, options = {}) => {
    const url = String(input)
    requests.push(url)
    if (url.includes('/status')) return Response.json(status)
    if (url.endsWith('/profiles')) return Response.json({ profiles: ['a', 's'].map(model => ({ id: `model-${model}`, task: 'face.analysis',
      label: `Face ${model.toUpperCase()}`, modelId: model, modelRevision: 'revision-1', dimension: 512, peoplePolicy: 'grouping',
      video: false, approved: model === 's', disposition: model === 'a' ? 'archived' : 'available', results: 1, clusters: 1 })) })
    if (url.includes('/people/search')) {
      searches.push(JSON.parse(String(options.body)))
      return Response.json({ items: [ada], total: 1, revision: 3 })
    }
    if (url.includes('/availability')) return Response.json({ available: true })
    if (url.includes('/preview-token')) return Response.json({ path: '/preview' })
    if (url.includes('/faces')) {
      const person = url.includes('personId=')
      const files = [...new Set(detailFaces.map(face => face.fileId))].map(id => ({ id, name: `${id}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-01-01T00:00:00Z' }))
      const frames = url.includes('frames=1')
      return Response.json({ items: person ? detailFaces : [], files: person ? files : [], total: person ? (frames ? detailFaces.length : files.length) : 0, frameTotal: detailFaces.length, revision: 3, person: person ? ada : null })
    }
    return Response.json({ items: [ada], total: 1, revision: 3 })
  })
  return { searches, requests }
}

async function renderPage(path = '/people') {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    host.remove()
  })
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [path] }, createElement(PeoplePage))))
  return { root, window: dom.window, document: dom.window.document }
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

test('header search, refresh and tab bar keep one stable geometry across People, Review and Unassigned', async () => {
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
  assert.deepEqual(tabLabels(), ['People', 'Review (4)', 'Unassigned'])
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
  assert.ok(document.querySelector('.people-search') === null, 'search is hidden')
  assert.ok(header.querySelector('.people-header-actions > button[aria-label="Refresh people"]'))
  assert.ok(header.querySelector('.people-header-actions'))
  assert.deepEqual([...tabBar.querySelectorAll('.people-tabs button')].map((b) => b.getAttribute('aria-pressed')), ['false', 'true', 'false'])
  assert.equal(tabBar.querySelector('.people-tabs button[aria-current="page"]').textContent, 'Review (4)')
  assert.ok(tabBar.querySelector('.people-tab-options button') === null, 'hidden toggle is People-only')

  await clickButton(document, 'Unassigned')
  assert.ok(document.querySelector('header.folio-hero') === header, 'header stays mounted')
  assert.ok(header.nextElementSibling === tabBar, 'tab bar stays directly below header')
  assert.ok(document.querySelector('.people-search') === null, 'search is hidden')
  assert.ok(header.querySelector('.people-header-actions > button[aria-label="Refresh people"]'))
  assert.equal(tabBar.querySelector('.people-tabs button[aria-current="page"]').textContent, 'Unassigned')
  assert.equal(searches.length, searchesBeforeFaceTabs, 'face tabs do not issue name searches')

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

test('people loading skeleton reserves matching header and tab bar geometry', async () => {
  const { PeopleLoading } = await vite.ssrLoadModule('/src/modules/ai/people/loading.tsx')
  const html = renderToStaticMarkup(createElement(PeopleLoading))
  assert.match(html, /class="people-page"/)
  assert.match(html, /class="people-header-actions"/)
  assert.match(html, /class="people-tab-bar"/)
  assert.match(html, /class="people-tabs"/)
  assert.match(html, /class="people-tab-options"/)
  assert.equal(html.match(/h-\[42px\]/g)?.length, 3)
})

afterEach(() => mock.restore())
