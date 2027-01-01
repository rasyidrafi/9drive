import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MemoryRouter, CompressionSettings, CompressionJobsAdmin, CompressionWorkersAdmin, MediaJobs, MediaWorkers
let root, container, calls, jobs
const item = (id, status = 'review') => ({ id, fileId: `file-${id}`, name: `${id}.jpg`, task: 'image.compress', status,
  mimeType: 'image/jpeg', outputMime: 'image/webp', originalBytes: '1000', outputBytes: '500',
  expiresAt: '2027-01-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', errorCode: null })
const overview = rows => ({ policy: { automatic: true, imageMiB: 5, videoMiB: 100, mode: 'review' }, workers: [], jobs: rows, nextCursor: null, savedBytes: '500' })

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, Event: dom.window.Event, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter } = await import('react-router'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@people-extension': fileURLToPath(new URL('../src/people-extension.ts', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ CompressionSettings, CompressionJobsAdmin, CompressionWorkersAdmin } = await vite.ssrLoadModule('/src/modules/settings/compression-settings.tsx'))
  ;({ MediaJobs, MediaWorkers } = await vite.ssrLoadModule('/src/modules/settings/media-settings.tsx'))
})
afterEach(async () => { if (root) await act(async () => root.unmount()); root = undefined; container?.remove() })
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render(hash, { component = CompressionSettings, isAdmin = true, beforeRead } = {}) {
  calls = []; jobs = [item('one'), item('two'), item('failed', 'failed')]
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    calls.push({ path: url.pathname + url.search, method: options.method || 'GET', ...(options.body && { body: JSON.parse(options.body) }) })
    if (url.pathname.endsWith('/compression') && !options.method) {
      if (beforeRead) await beforeRead()
      const status = url.searchParams.get('status')
      const task = url.searchParams.get('task')
      const rows = jobs.filter(job => (!status || job.status === status) && (!task || job.task === task))
      const requestedPage = url.searchParams.get('page')
      if (requestedPage !== null) {
        const total = rows.length
        const pageCount = Math.max(1, Math.ceil(total / 40))
        const page = Math.min(Number(requestedPage), pageCount)
        return Response.json({ ...overview(rows.slice((page - 1) * 40, page * 40)), total, page })
      }
      return Response.json(overview(rows))
    }
    if (url.pathname.endsWith('/compression/policy')) return Response.json({})
    if (url.pathname.includes('/compression/jobs/') && options.method === 'POST') return Response.json({})
    return new Response('{}', { status: 404 })
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => { root.render(createElement(MemoryRouter, { initialEntries: [`/settings${hash}`] }, createElement(component, { isAdmin }))) })
  await act(async () => {})
}
const button = label => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === label)
const filterByFirstOption = label => [...container.querySelectorAll('.settings-job-filter select')].find(node => node.options[0]?.textContent === label)
const statusFilter = () => filterByFirstOption('All statuses')
const typeFilter = () => filterByFirstOption('All types')

test('compression details explain current and legacy skips without guessing a reason', async () => {
  const { CompressionJobDetails } = await vite.ssrLoadModule('/src/modules/settings/compression-job-presentation.tsx')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  const renderDetails = errorCode => act(async () => root.render(createElement(CompressionJobDetails, {
    job: { ...item('clip', 'skipped'), errorCode, outputBytes: null, outputMime: null },
  })))
  await renderDetails('VIDEO_DURATION')
  assert.match(container.textContent, /three hours/)
  await renderDetails('INSUFFICIENT_SAVINGS')
  assert.match(container.textContent, /original is unchanged/i)
  await renderDetails('UNSUPPORTED')
  assert.match(container.textContent, /did not report/)
})

test('history distinguishes retained partial output, failure, no savings, and waiting for capacity', async () => {
  await render('#compression-history')
  jobs = [
    { ...item('partial', 'completed'), retainedCopy: true, partialFrames: 12 },
    { ...item('savings', 'skipped'), errorCode: 'INSUFFICIENT_SAVINGS' },
    { ...item('capacity', 'waiting'), errorCode: null },
  ]
  await act(async () => button('Refresh').click())
  assert.match(container.textContent, /Original kept/)
  assert.match(container.textContent, /Incomplete output: 12 verified frames/)
  assert.match(container.textContent, /Waiting for a matching worker/)
  assert.match(container.textContent, /Original preserved/)
  const download = button('Download compressed copy')
  assert.ok(download)
  await act(async () => download.click())
  assert.ok(calls.some(call => call.path === '/compression/jobs/partial/derivative' && call.method === 'POST'))
  assert.match(container.textContent, /Download unavailable/)
})

test('partial review results cannot be submitted for bulk replacement', async () => {
  await render('#compression-review')
  jobs = [{ ...item('partial'), partialFrames: 8 }]
  await act(async () => container.querySelector('nav[aria-label="Compression"] a[aria-current]').click())
  assert.match(container.textContent, /Incomplete output · 8 verified frames/)
  await act(async () => container.querySelector('input[aria-label="Select partial.jpg"]').click())
  await act(async () => button('Replace selected').click())
  await act(async () => button('Replace originals').click())
  assert.ok(!calls.some(call => call.method === 'POST' && call.path.endsWith('/replace')))
  assert.match(container.textContent, /Incomplete output cannot replace the original/)
})

test('compression tabs keep titles and the history filters in the section header', async () => {
  await render('#compression')
  for (const [tab, title] of [['Settings', 'New uploads & imports'], ['Review', 'Ready for review'], ['History', 'Compression activity']]) {
    const link = [...container.querySelectorAll('nav[aria-label="Compression"] a')].find(node => node.textContent.trim() === tab)
    await act(async () => link.click())
    const header = container.querySelector('.settings-section-header')
    assert.equal(header.querySelector('h4').textContent, title)
    assert.ok(header.classList.contains(tab === 'History' ? 'min-h-[34px]' : 'h-[34px]'))
    assert.ok(header.classList.contains('items-center'))
    assert.equal(Boolean(header.querySelector('select')), tab === 'History')
  }
})

async function switchCompressionTab(name) {
  const link = [...container.querySelectorAll('nav[aria-label="Compression"] a')].find(item => item.textContent.startsWith(name))
  await act(async () => link.click())
}

test('all compression subtabs reserve their own content on the initial read', async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  await render('#compression', { beforeRead: () => pending })
  assert.ok(container.querySelector('.skeleton .compression-policy-skeleton'))
  await switchCompressionTab('Review')
  assert.equal(container.querySelector('#compression-jobs-title').textContent, 'Ready for review')
  assert.ok(container.querySelector('.skeleton .settings-review-head'))
  assert.equal(container.querySelectorAll('.skeleton .settings-job-summary[data-layout="review"]').length, 3)
  await switchCompressionTab('History')
  assert.equal(container.querySelector('#compression-jobs-title').textContent, 'Compression activity')
  const filterSkeletons = [...container.querySelectorAll('.settings-job-filter .folio-dropdown.skeleton-bone')]
  assert.equal(filterSkeletons.length, 2)
  assert.ok(filterSkeletons.every(slot => slot.dataset.variant === 'sm' && slot.dataset.width === 'full'))
  assert.ok(container.querySelector('.skeleton .settings-job-summary[data-layout="history"]'))
  await act(async () => finish())
  assert.ok(container.querySelector('.settings-job-filter select'))
  assert.ok(!container.querySelector('.skeleton .settings-job-summary'))
  assert.ok(container.querySelector('ul[aria-label="Compression jobs"] .settings-job-summary[data-layout="history"]'))
})

test('the header Refresh reads the active compression subtab and preserves unsaved settings', async () => {
  const { SettingsDetailHeader, SettingsRefreshScope } = await vite.ssrLoadModule('/src/modules/settings/detail.tsx')
  function Processing() {
    return createElement(SettingsRefreshScope, { scope: 'processing-compression' },
      createElement(SettingsDetailHeader, { title: 'Processing' }), createElement(CompressionSettings))
  }
  await render('#compression', { component: Processing })
  const refresh = async (path) => {
    const actions = container.querySelector('.settings-detail-header-actions')
    assert.equal(actions.querySelectorAll('button').length, 1)
    const before = calls.length
    await act(async () => actions.querySelector('button').click())
    assert.deepEqual(calls.slice(before), [{ path, method: 'GET' }])
  }
  await act(async () => container.querySelector('input[role="switch"]').click())
  assert.equal(button('Save compression settings').disabled, false)
  await switchCompressionTab('Review')
  await refresh('/compression?status=review&page=1')
  await switchCompressionTab('Settings')
  await refresh('/compression')
  assert.equal(button('Save compression settings').disabled, false)
  assert.equal(container.querySelector('input[role="switch"]').checked, false)
  await switchCompressionTab('History')
  const filter = statusFilter()
  await act(async () => {
    filter.value = 'failed'
    filter.dispatchEvent(new Event('change', { bubbles: true }))
  })
  await refresh('/compression?status=failed&page=1')
  assert.equal(filter.value, 'failed')
})

test('switching compression tabs reuses cached overview pages without refetching', async () => {
  await render('#compression')
  await switchCompressionTab('Review')
  assert.match(container.textContent, /two\.jpg/)
  assert.doesNotMatch(container.textContent, /failed\.jpg/)
  await switchCompressionTab('History')
  assert.match(container.textContent, /failed\.jpg/)
  await switchCompressionTab('Settings')
  await switchCompressionTab('Review')
  assert.match(container.textContent, /two\.jpg/)
  assert.doesNotMatch(container.textContent, /failed\.jpg/)
  assert.deepEqual(calls.map(call => call.path), ['/compression', '/compression?status=review&page=1', '/compression?page=1'])
})

test('opening Settings from a Review deep link uses the existing policy', async () => {
  await render('#compression-review')
  await switchCompressionTab('Settings')
  assert.match(container.textContent, /Automatic compression/)
  await switchCompressionTab('Review')
  assert.deepEqual(calls.map(call => call.path), ['/compression?status=review&page=1'])
})

test('a pending review read is shared across tab switches and a mutation invalidates history', async () => {
  await render('#compression')
  const originalFetch = globalThis.fetch
  let finish, reads = 0
  globalThis.fetch = async (input, options) => {
    if (String(input).endsWith('/compression?status=review&page=1') && ++reads === 1) {
      await new Promise(resolve => { finish = resolve })
    }
    return originalFetch(input, options)
  }
  await switchCompressionTab('Review')
  await switchCompressionTab('History')
  await switchCompressionTab('Review')
  assert.equal(reads, 1)
  await act(async () => finish())
  await act(async () => container.querySelector('input[aria-label="Select one.jpg"]').click())
  await act(async () => button('Keep original selected').click())
  await switchCompressionTab('History')
  assert.equal(calls.filter(call => call.path === '/compression?page=1').length, 2)
  globalThis.fetch = originalFetch
})

test('review keeps its heading visible when the queue becomes empty', async () => {
  await render('#compression-review')
  const title = () => container.querySelector('#compression-jobs-title')
  assert.equal(title().textContent, 'Ready for review')
  assert.ok(!title().classList.contains('sr-only'))
  jobs = []
  await act(async () => container.querySelector('nav[aria-label="Compression"] a[aria-current]').click())
  assert.match(container.textContent, /Nothing to review/)
  assert.equal(title().textContent, 'Ready for review')
  assert.ok(!title().classList.contains('sr-only'))
})

test('Reselecting the review subtab reloads the currently selected review query', async () => {
  await render('#compression-review')
  const refresh = container.querySelector('nav[aria-label="Compression"] a[aria-current]')
  assert.equal(refresh.textContent.trim(), 'Review')
  calls.length = 0
  await act(async () => refresh.click())
  assert.deepEqual(calls, [{ path: '/compression?status=review&page=1', method: 'GET' }])
})

test('review requests the review-only queue, selects rows and confirms bulk replacement', async () => {
  await render('#compression-review')
  assert.ok(calls.some(call => call.path === '/compression?status=review&page=1'))
  assert.match(container.textContent, /one\.jpg/)
  assert.ok(container.querySelector('ul[aria-label="Copies awaiting review"] .settings-job-summary[data-layout="review"]'))
  assert.doesNotMatch(container.textContent, /failed\.jpg/)
  assert.equal(container.querySelector('a[aria-current="page"]').textContent, 'Review')
  await act(async () => container.querySelector('input[aria-label="Select one.jpg"]').click())
  assert.match(container.textContent, /1 selected/)
  await act(async () => button('Replace selected').click())
  assert.match(container.querySelector('dialog').textContent, /permanently deletes originals/i)
  assert.equal(calls.filter(call => call.method === 'POST').length, 0)
  await act(async () => button('Replace originals').click())
  assert.deepEqual(calls.find(call => call.path === '/compression/jobs/one/replace'), { path: '/compression/jobs/one/replace', method: 'POST', body: {} })
  assert.ok(!calls.some(call => call.path === '/compression/jobs/two/replace'))
})

test('review numbered pages retain selections and select-all stays on the current page', async () => {
  await render('#compression-review')
  jobs = Array.from({ length: 45 }, (_, index) => item(`job-${index}`))
  await act(async () => button('Refresh').click())
  const pager = () => container.querySelector('nav[aria-label="Compression review pages"]')
  assert.match(pager().textContent, /1–40 of 45 · Page 1 of 2/)
  assert.doesNotMatch(container.textContent, /job-40\.jpg/)
  await act(async () => container.querySelector('input[aria-label="Select job-0.jpg"]').click())
  assert.match(container.textContent, /1 selected/)
  await act(async () => button('Next').click())
  assert.ok(calls.some(call => call.path === '/compression?status=review&page=2'))
  assert.match(pager().textContent, /41–45 of 45 · Page 2 of 2/)
  assert.ok(container.querySelector('input[aria-label="Select job-0.jpg"]') === null)
  await act(async () => container.querySelector('input[aria-label="Select job-40.jpg"]').click())
  assert.match(container.textContent, /2 selected/)
  await act(async () => button('Previous').click())
  assert.equal(container.querySelector('input[aria-label="Select job-0.jpg"]').checked, true)
  const selectAll = [...container.querySelectorAll('input[type="checkbox"]')].find(input => input.parentElement.textContent.includes('Select all'))
  assert.equal(selectAll.indeterminate, true)
  await act(async () => selectAll.click())
  assert.match(container.textContent, /41 selected/)
  await act(async () => selectAll.click())
  assert.match(container.textContent, /1 selected/)
})

test('bulk replacement waits for each job and reloads once after partial failure', async () => {
  await render('#compression-review')
  const originalFetch = globalThis.fetch
  const submitted = []
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  globalThis.fetch = (input, options) => {
    if (options?.method !== 'POST') return originalFetch(input, options)
    const path = new URL(String(input), 'https://9drive.test').pathname
    submitted.push(path)
    return path.endsWith('/one/replace') ? first.promise : second.promise
  }
  await act(async () => {
    container.querySelector('input[aria-label="Select two.jpg"]').click()
    container.querySelector('input[aria-label="Select one.jpg"]').click()
  })
  await act(async () => button('Replace selected').click())
  calls.length = 0
  await act(async () => button('Replace originals').click())
  assert.deepEqual(submitted, ['/compression/jobs/one/replace'])
  assert.deepEqual(calls, [])
  await act(async () => first.resolve(new Response('{}', { status: 500 })))
  assert.deepEqual(submitted, ['/compression/jobs/one/replace', '/compression/jobs/two/replace'])
  assert.deepEqual(calls, [])
  await act(async () => second.resolve(Response.json({})))
  assert.deepEqual(calls, [{ path: '/compression?status=review&page=1', method: 'GET' }])
  assert.match(container.textContent, /Replaced 1 job; 1 could not be replaced/)
})

test('history exposes filter and expandable retry without mixing bulk review controls', async () => {
  await render('#compression-history')
  assert.ok(calls.some(call => call.path === '/compression?page=1'))
  assert.ok(container.querySelector('input[aria-label="Select one.jpg"]') === null)
  const filter = statusFilter()
  await act(async () => { filter.value = 'failed'; filter.dispatchEvent(new window.Event('change', { bubbles: true })) })
  assert.ok(calls.some(call => call.path === '/compression?status=failed&page=1'))
  const details = container.querySelector('.settings-job-row details')
  assert.ok(details && !details.open)
  details.open = true
  await act(async () => button('Retry').click())
  assert.ok(calls.some(call => call.path === '/compression/jobs/failed/retry' && call.method === 'POST'))
})

test('History retains the status filter and full disclosure metadata without duplicating savings summary', async () => {
  await render('#compression-history')
  const select = statusFilter()
  assert.equal(select.options[0].textContent, 'All statuses')
  assert.doesNotMatch(container.textContent, /Space saved/)
  const details = container.querySelector('.settings-job-row details')
  await act(async () => details.querySelector('summary').click())
  assert.equal(details.open, true)
  assert.deepEqual([...details.querySelectorAll('dt')].map(node => node.textContent), [
    'Format', 'Original', 'Output', 'Savings', 'Created', 'Queued', 'Started', 'Processing finished', 'Completed', 'Expires',
  ])
})

test('history renders one numbered page with the gallery pager and resets on status change', async () => {
  let holdRead
  await render('#compression-history', { beforeRead: () => holdRead?.promise })
  jobs = [
    ...Array.from({ length: 82 }, (_, index) => item(`done-${index}`, 'completed')),
    item('bad-0', 'failed'), item('bad-1', 'failed'), item('bad-2', 'failed'),
  ]
  await act(async () => button('Refresh').click())
  const pager = () => container.querySelector('nav[aria-label="Compression history pages"]')
  assert.ok(calls.some(call => call.path === '/compression?page=1'))
  assert.match(pager().textContent, /1–40 of 85 · Page 1 of 3/)
  assert.doesNotMatch(container.textContent, /done-40\.jpg/)
  const pageTwo = Promise.withResolvers()
  holdRead = pageTwo
  await act(async () => button('Next').click())
  assert.ok(calls.some(call => call.path === '/compression?page=2'))
  assert.equal(pager().getAttribute('aria-busy'), 'true')
  assert.equal(pager().querySelector('[role="status"]').textContent, '')
  assert.ok(container.querySelector('.skeleton .settings-job-summary[data-layout="history"]'))
  holdRead = undefined
  await act(async () => pageTwo.resolve())
  assert.match(pager().textContent, /41–80 of 85 · Page 2 of 3/)
  assert.doesNotMatch(container.textContent, /done-0\.jpg/)
  const filter = statusFilter()
  await act(async () => { filter.value = 'failed'; filter.dispatchEvent(new window.Event('change', { bubbles: true })) })
  assert.ok(calls.some(call => call.path === '/compression?status=failed&page=1'))
  assert.match(pager().textContent, /1–3 of 3 · Page 1 of 1/)
  const next = [...pager().querySelectorAll('button')].find(node => node.textContent.trim() === 'Next')
  assert.equal(next.disabled, true)
})

test('history filters by compression type to the left of the status filter', async () => {
  await render('#compression-history')
  const filters = container.querySelector('.settings-job-filters')
  assert.ok(filters)
  assert.ok(filters.closest('.settings-section-header'))
  assert.deepEqual([...filters.querySelectorAll('.settings-job-filter select')].map(node => node.options[0].textContent), ['All types', 'All statuses'])
  jobs = [
    { ...item('photo', 'completed'), task: 'image.compress' },
    { ...item('clip', 'completed'), task: 'video.compress', mimeType: 'video/mp4', outputMime: 'video/mp4' },
  ]
  await act(async () => button('Refresh').click())
  const selects = [...container.querySelectorAll('.settings-job-filter select')]
  assert.deepEqual(selects.map(node => node.options[0].textContent), ['All types', 'All statuses'])
  assert.ok(selects.every(select => select.dataset.variant === 'sm' && select.dataset.width === 'full'))
  assert.deepEqual([...typeFilter().options].slice(1).map(option => option.textContent), ['Image compression', 'Video compression'])
  await act(async () => { typeFilter().value = 'video.compress'; typeFilter().dispatchEvent(new window.Event('change', { bubbles: true })) })
  assert.ok(calls.some(call => call.path === '/compression?task=video.compress&page=1'))
  assert.match(container.textContent, /clip\.jpg/)
  assert.match(container.textContent, /Video compression/)
  assert.doesNotMatch(container.textContent, /photo\.jpg/)
})

test('admin jobs retry only failed jobs and keep review in personal Compression', async () => {
  await render('#jobs-compression', { component: CompressionJobsAdmin })
  assert.match(container.textContent, /Your account only/)
  assert.ok(container.querySelector('button[aria-label="Review one.jpg"]') === null)
  assert.ok(container.querySelector('input[aria-label="Select one.jpg"]') === null)
  const failed = container.querySelector('button[aria-label="Retry failed.jpg"]')
  failed.closest('details').open = true
  await act(async () => failed.click())
  assert.deepEqual(calls.find(call => call.method === 'POST'), { path: '/compression/jobs/failed/retry', method: 'POST', body: {} })
})

test('compression settings stage changes until save and reset to the last saved policy', async () => {
  await render('#compression')
  const mode = container.querySelector('.policy-mode select')
  const automatic = container.querySelector('input[role="switch"]')
  const save = button('Save compression settings')
  const reset = button('Reset changes')
  const patches = () => calls.filter(call => call.method === 'PATCH')
  const changeMode = value => act(async () => {
    mode.value = value
    mode.dispatchEvent(new Event('change', { bubbles: true }))
  })
  assert.ok(save.disabled && reset.disabled)
  await changeMode('replace')
  assert.match(container.querySelector('.policy-mode').textContent, /original, which is then deleted/)
  assert.match(container.textContent, /Changes apply to future jobs only/)
  assert.ok(!save.disabled && !reset.disabled)
  await changeMode('review')
  assert.ok(save.disabled && reset.disabled)
  await changeMode('replace')
  await act(async () => reset.click())
  assert.equal(mode.value, 'review')
  assert.deepEqual(patches(), [])
  await changeMode('replace')
  await act(async () => automatic.click())
  assert.deepEqual(patches(), [])
  await act(async () => save.click())
  assert.deepEqual(patches(), [{ path: '/compression/policy', method: 'PATCH', body: { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'replace', confirmDeleteOriginal: true } }])
  assert.ok(save.disabled && reset.disabled)
  await changeMode('review')
  await act(async () => reset.click())
  assert.equal(mode.value, 'replace')
  assert.equal(patches().length, 1)
})

test('a failed compression save keeps edits available for retry or reset', async () => {
  await render('#compression')
  globalThis.fetch = async () => new Response('{}', { status: 500 })
  const automatic = container.querySelector('input[role="switch"]')
  const save = button('Save compression settings')
  await act(async () => automatic.click())
  await act(async () => save.click())
  assert.ok(!automatic.checked && !save.disabled)
  assert.match(container.textContent, /Request failed/)
  await act(async () => button('Reset changes').click())
  assert.ok(automatic.checked && save.disabled)
})

test('owner retains last known policy after a refresh error and pauses writes', async () => {
  await render('#compression', { isAdmin: false })
  const automatic = container.querySelector('input[role="switch"]')
  assert.equal(automatic.checked, true)
  assert.doesNotMatch(container.textContent, /Manage workers|View jobs/)
  await act(async () => automatic.click())
  await act(async () => button('Save compression settings').click())
  assert.equal(calls.find(call => call.method === 'PATCH').body.automatic, false)
  globalThis.fetch = async () => new Response('{}', { status: 503 })
  await act(async () => container.querySelector('nav[aria-label="Compression"] a[aria-current]').click())
  assert.match(container.textContent, /Showing the last known values/)
  assert.equal(automatic.checked, false)
  assert.equal(automatic.matches(':disabled'), true)
})

async function renderMedia(component, empty = false, workers = []) {
  calls = []
  const data = { policy: { imageEnabled: true, videoEnabled: true, imageRouting: 'external-only', videoRouting: 'external-only', backfillActive: false },
    workers,
    counts: empty ? {} : { failed: 1 }, outputBytes: 0,
    jobs: empty ? [] : [{ id: 'job', fileId: 'file', fileName: 'Garden.jpg', task: 'image.thumbnail', status: 'failed', attempt: 2, workerId: 'worker-1', errorCode: 'TEMPORARY', updatedAt: '2026-01-01T00:00:00Z' }] }
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    calls.push({ path: url.pathname, method: options.method || 'GET', ...(options.body ? { body: JSON.parse(options.body) } : {}) })
    return Response.json(url.pathname.endsWith('/overview') ? data : {})
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(component))))
  await act(async () => {})
}

test('thumbnail jobs use the shared expandable row and retain the batch retry endpoint', async () => {
  await renderMedia(MediaJobs)
  const row = container.querySelector('.settings-job-row details')
  assert.ok(row && !row.open)
  assert.match(row.querySelector('summary').textContent, /Garden\.jpg.*Image thumbnails.*Failed/)
  assert.match(row.querySelector('.settings-job-details').textContent, /TEMPORARY/)
  const regenerate = [...row.querySelectorAll('button')].find(item => item.textContent.trim() === 'Regenerate thumbnail')
  assert.ok(regenerate)
  assert.ok(regenerate.classList.contains('max-w-[220px]'))
  assert.ok(regenerate.classList.contains('justify-self-end'))
  await act(async () => button('Retry failed jobs').click())
  assert.ok(calls.some(call => call.path === '/system/media/retry' && call.method === 'POST'))
})

test('empty thumbnail workers use the shared illustration and retain routing and registration', async () => {
  await renderMedia(MediaWorkers, true)
  assert.match(container.textContent, /No external workers/)
  assert.ok(container.querySelector('.empty-state') || container.querySelector('svg'))
  assert.match(container.textContent, /Thumbnail routing/)
  assert.ok(button('Register worker'))
})

test('thumbnail routing offers only external workers and saves the selected worker', async () => {
  await renderMedia(MediaWorkers, true, [{ id: 'thumbnail-box', name: 'Thumbnail box', status: 'active', online: true,
    grants: [{ task: 'image.thumbnail' }], lastSeenAt: null, capacity: 1, formats: ['image/jpeg'] }])
  const mode = container.querySelector('#media-image-routing')
  assert.deepEqual([...mode.options].map(option => option.value), ['external-only', 'worker:thumbnail-box'])
  await act(async () => { mode.value = 'worker:thumbnail-box'; mode.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => button('Save routing').click())
  const patch = calls.find(call => call.path === '/system/media/policy' && call.method === 'PATCH')
  assert.deepEqual(patch.body, { imageRouting: 'worker:thumbnail-box' })
  assert.doesNotMatch(container.textContent, /Built-in worker/)
})

test('compression shows only external workers with lifecycle and registration controls', async () => {
  calls = []
  const workers = [
    { id: 'builtin', name: 'Local', tasks: ['image.compress'], online: true, paused: false },
    { id: 'external', name: 'Remote', tasks: ['image.compress', 'video.compress'], online: true, paused: false },
  ]
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    calls.push({ path: url.pathname, method: options.method || 'GET' })
    return Response.json(options.method ? {} : { ...overview([]), workers })
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(CompressionWorkersAdmin))))
  await act(async () => {})
  const local = container.querySelector('ul[aria-label="Built-in compression worker"]')
  const external = container.querySelector('ul[aria-label="External compression workers"]')
  assert.ok(local === null)
  assert.doesNotMatch(container.textContent, /Local/)
  assert.match(external.textContent, /Remote/)
  assert.ok(button('Register worker'))
  await act(async () => external.querySelector('button[aria-label="Pause Remote"]').click())
  assert.ok(calls.some(call => call.path === '/compression/workers/external/pause' && call.method === 'POST'))
  assert.ok(external.querySelector('button[aria-label="Resume Remote"]'))
  await act(async () => external.querySelector('button[aria-label="Revoke Remote"]').click())
  const dialog = container.querySelector('dialog')
  assert.ok(dialog)
  assert.equal(calls.some(call => call.path.endsWith('/revoke')), false)
  const revoke = [...dialog.querySelectorAll('button')].find(item => item.textContent.trim() === 'Revoke worker')
  await act(async () => revoke.click())
  assert.ok(calls.some(call => call.path === '/compression/workers/external/revoke' && call.method === 'POST'))
})

test('worker registration sends exact approved grants and only shows the token once', async () => {
  const token = 'mock-compression-worker-token'
  const requests = []
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    if (!options.method) return Response.json(overview([]))
    requests.push({ path: url.pathname, method: options.method, cache: options.cache, body: JSON.parse(options.body) })
    return Response.json({ token })
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(CompressionWorkersAdmin))))
  await act(async () => button('Register worker').click())
  const form = container.querySelector('dialog form')
  const name = form.querySelector('input[required]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(name, '  Studio encoder  ')
    name.dispatchEvent(new window.Event('input', { bubbles: true }))
    form.querySelector('input[type="checkbox"][required]').click()
    form.querySelector('input[value="video.compress"]').click()
    form.querySelector('input[value="image.compress"]').click()
  })
  await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  assert.deepEqual(requests, [{ path: '/compression/workers', method: 'POST', cache: 'no-store', body: { trusted: true, name: 'Studio encoder', tasks: ['image.compress', 'video.compress'] } }])
  assert.equal(container.querySelector('dialog[open] input[readonly]').value, token)
  await act(async () => button('Done').click())
  assert.ok(container.querySelector('input[readonly]') === null)
  assert.doesNotMatch(container.innerHTML, /mock-compression-worker-token/)
})
