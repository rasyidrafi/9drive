import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
const date = '2025-01-01T00:00:00Z'
let dom, vite, act, h, createRoot, MemoryRouter, Routes, Route, Outlet, useLocation, AllFilesPage, FileBrowser

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test', pretendToBeVisual: true })
  const { window } = dom
  Object.assign(globalThis, {
    window, document: window.document, localStorage: window.localStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    Event: window.Event, EventTarget: window.EventTarget, IS_REACT_ACT_ENVIRONMENT: true,
    AbortController: window.AbortController, AbortSignal: window.AbortSignal,
    getComputedStyle: window.getComputedStyle.bind(window),
    requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ default: { act, createElement: h } } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter, Routes, Route, Outlet, useLocation } = await import('react-router'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: {
      '@': src, '@people-extension': `${src}/people-extension.ts`, '@file-image-tasks': `${src}/file-image-tasks.ts`,
    } },
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'file-browser-upload-boundary',
      load(id) {
        if (id === `${src}/context/UploadContext.tsx`) {
          return 'const actions = { uploadFiles({ files }) { throw new Error(`Unexpected upload of ${files.length} files`) } }; export const useUploadActions = () => actions'
        }
      },
    }],
  })
  ;({ AllFilesPage, FileBrowser } = await vite.ssrLoadModule('/src/pages/AllFilesPage.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

function file(id, name, folderId = null) {
  return { id, name, folderId, mimeType: 'application/pdf', sizeBytes: '100', createdAt: date, thumbnailVersion: '1' }
}

function Workspace() {
  const { search } = useLocation()
  return h('div', { 'data-route-search': search }, h(Outlet, { context: { accounts: [] } }))
}

async function mount(onMutation, initialPath = '/all-files', initialRootFiles = [file('guide', 'Guide.pdf')], starredIds = [], availability) {
  const requests = []
  const rootFiles = [...initialRootFiles]
  const folderFiles = [file('draft', 'Draft.pdf', 'reports')]
  const unexpected = []
  spyOn(globalThis, 'fetch').mockImplementation(async (input, { method = 'GET', body } = {}) => {
    const url = new URL(input)
    requests.push({ url, method })
    if (onMutation && (method === 'PATCH' || (method === 'POST' && url.pathname === '/folders'))) {
      return onMutation(url.pathname, JSON.parse(body))
    }
    if (method === 'GET' && url.pathname === '/library/stars') return Response.json({ fileIds: starredIds })
    if (method === 'GET' && url.pathname === '/folders' && url.searchParams.get('all') === '1') {
      return Response.json({ folders: [{ id: 'reports', name: 'Reports', color: 'blue', updatedAt: date }] })
    }
    if (method === 'GET' && url.pathname === '/files') {
      const { searchParams } = url
      const scoped = searchParams.has('folderId') ? folderFiles
        : url.searchParams.get('rootOnly') === '1' ? rootFiles : [...folderFiles, ...rootFiles]
      const files = searchParams.has('fileId') ? scoped.filter(row => row.id === searchParams.get('fileId')) : scoped
      if (searchParams.has('page')) {
        const limit = Number(searchParams.get('limit'))
        const page = Math.min(Number(searchParams.get('page')), Math.max(1, Math.ceil(files.length / limit)))
        return Response.json({ files: files.slice((page - 1) * limit, page * limit), total: files.length, nextCursor: null, page })
      }
      return Response.json({ files, total: files.length, nextCursor: null })
    }
    if (method === 'POST' && url.pathname === '/files/guide/preview-token') return Response.json({ path: '/fixture-preview' })
    if (method === 'GET' && [...rootFiles, ...folderFiles].some(row => url.pathname === `/files/${row.id}/availability`)) {
      return availability ? await availability() : Response.json({ available: true })
    }
    const detailFile = rootFiles.find(row => url.pathname === `/files/${row.id}`)
    if (method === 'GET' && detailFile) return Response.json({ file: detailFile })
    unexpected.push(`${method} ${url.pathname}${url.search}`)
    return Response.json({ message: `Unexpected test request: ${method} ${url.pathname}${url.search}` }, { status: 500 })
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    container.remove()
    assert.deepEqual(unexpected, [])
  })
  await act(async () => root.render(h(MemoryRouter, { initialEntries: [initialPath] },
    h(Routes, null, h(Route, { element: h(Workspace) },
      h(Route, { path: '/all-files', element: h(AllFilesPage) }),
      h(Route, { path: '/starred', element: h(AllFilesPage, { starredOnly: true }) }),
      h(Route, { path: '/recent', element: h(FileBrowser, { view: 'recent' }) }))))))
  return {
    container, rootFiles, folderFiles, requests,
    search: () => new URLSearchParams(container.firstElementChild.dataset.routeSearch),
    listings: () => requests.filter(({ url }) => url.pathname === '/files'),
  }
}

async function click(container, selector) {
  const control = container.querySelector(selector)
  assert.ok(control, `Missing control: ${selector}`)
  await act(async () => control.click())
}

test('file details show stored original resolution without loading the source', async () => {
  const video = { ...file('video', 'Video.mp4'), mimeType: 'video/mp4', thumbnailVersion: '', mediaWidth: 2560, mediaHeight: 1440 }
  const old = { ...video, id: 'old', name: 'Old.mp4', mediaWidth: null, mediaHeight: null }
  const { container, requests } = await mount(undefined, '/all-files', [video, old])
  assert.deepEqual(requests.filter(({ url }) => url.pathname.endsWith('/availability')), [])
  async function openDetails(name) {
    await click(container, `[aria-label="Open ${name} menu"]`)
    const details = [...container.querySelectorAll('dialog[open] button')].find(button => button.textContent === 'Details')
    assert.ok(details)
    await act(async () => details.click())
    return [...container.querySelectorAll('dialog[open] dt')].find(term => term.textContent === 'Resolution')?.nextElementSibling?.textContent
  }
  assert.equal(await openDetails(video.name), '2560 × 1440 px')
  await click(container, 'dialog[open] [aria-label="Close dialog"]')
  assert.equal(await openDetails(old.name), 'Not available yet')
  assert.deepEqual(requests.filter(({ url }) => url.pathname.startsWith('/files/')).map(({ url }) => url.pathname), ['/files/video/availability', '/files/old/availability', '/files/old'])
})

test('a detail request can overlap the storage check but missing files never display its result', async () => {
  let finish
  const availability = new Promise(resolve => { finish = resolve })
  const video = { ...file('old', 'Old.mp4'), mimeType: 'video/mp4', thumbnailVersion: '' }
  const { container, requests } = await mount(undefined, '/all-files', [video], [], () => availability)
  await click(container, '[aria-label="Open Old.mp4 menu"]')
  const details = [...container.querySelectorAll('dialog[open] button')].find(button => button.textContent === 'Details')
  await act(async () => details.click())
  assert.deepEqual(requests.filter(({ url }) => url.pathname.startsWith('/files/')).map(({ url }) => url.pathname),
    ['/files/old/availability', '/files/old'])
  assert.ok(container.querySelector('dialog[open] dl') === null)
  await act(async () => finish(Response.json({ available: false })))
  assert.match(container.querySelector('dialog[open]').textContent, /File unavailable/)
  assert.ok(container.querySelector('dialog[open] dl') === null)
})

test('already-compressed media has no compress action in its menu or details', async () => {
  const video = { ...file('video', 'Video.mp4'), mimeType: 'video/mp4', thumbnailVersion: '', mediaWidth: 1920, mediaHeight: 1080 }
  const compressed = { ...video, id: 'compressed', name: 'Compressed.mp4', compressed: true }
  const { container } = await mount(undefined, '/all-files', [video, compressed])
  const action = label => [...container.querySelectorAll('dialog[open] button')].find(button => button.textContent.trim() === label)
  for (const [entry, canCompress] of [[compressed, false], [video, true]]) {
    await click(container, `[aria-label="Open ${entry.name} menu"]`)
    assert.equal(Boolean(action('Compress')), canCompress)
    const details = action('Details')
    assert.ok(details)
    await act(async () => details.click())
    assert.equal(Boolean(action('Compress video')), canCompress)
    await click(container, 'dialog[open] [aria-label="Close dialog"]')
  }
})

test('dropping a file into a folder reports the move once, in a dismissible toast', async () => {
  const { container } = await mount((path, body) => {
    assert.equal(path, '/files/batch')
    assert.deepEqual(body, { fileIds: ['guide'], folderId: 'reports' })
    return Response.json({ status: 'ok' })
  })
  const drop = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
    dataTransfer: { types: ['text/plain'], getData: () => 'guide' },
  })
  await act(async () => container.querySelector('.folio-folders article').dispatchEvent(drop))
  const dismiss = '[aria-label="Dismiss notification"]'
  assert.equal(container.querySelector(dismiss)?.parentElement.querySelector('[role="status"]').textContent, 'File moved')
  await click(container, dismiss)
  assert.doesNotMatch(container.textContent, /moved/i)
})

test('settings confirmations use a toast while errors stay inline', async () => {
  const { StorageNotice } = await vite.ssrLoadModule('/src/modules/storage/storage-ui.tsx')
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  onTestFinished(async () => { await act(async () => root.unmount()); container.remove() })
  const render = feedback => act(async () => root.render(h(StorageNotice, { feedback })))
  await render({ text: 'Routing saved.' })
  assert.equal(container.querySelector('[role="status"]').textContent, 'Routing saved.')
  await click(container, '[aria-label="Dismiss notification"]')
  assert.equal(container.textContent, '')
  await render({ text: 'Routing failed.', error: true })
  assert.equal(container.querySelector('.storage-notice[role="alert"]').textContent, 'Routing failed.')
})

test('folder navigation scopes listing requests and upload completion refreshes that folder', async () => {
  const { container, folderFiles, search, listings } = await mount()
  assert.deepEqual([...container.querySelectorAll('h2')].map(heading => heading.textContent), ['Folders', 'My files'])
  assert.match(container.textContent, /Guide\.pdf/)
  assert.doesNotMatch(container.textContent, /Draft\.pdf/)
  assert.equal(listings()[0].url.searchParams.get('rootOnly'), '1')
  assert.equal(listings()[0].url.searchParams.get('folderCounts'), '1')
  assert.deepEqual(listings().map(({ url }) => url.searchParams.get('folderId')), [null])
  await click(container, 'button[title="Reports"]')
  assert.equal(search().get('folderId'), 'reports')
  assert.equal(container.querySelector('h1').textContent, 'Reports')
  assert.match(container.textContent, /Draft\.pdf/)
  assert.equal(container.querySelector('.folio-bytes')?.textContent, '100 B')
  assert.ok(container.querySelector('[aria-label="Show file sizes"]') === null)
  assert.doesNotMatch(container.textContent, /Guide\.pdf/)
  assert.equal(listings().at(-1).url.searchParams.has('rootOnly'), false)

  folderFiles.push(file('uploaded', 'Uploaded.pdf', 'reports'))
  await act(async () => window.dispatchEvent(new window.Event('9drive:upload-completed')))
  assert.match(container.textContent, /Uploaded\.pdf/)
  assert.deepEqual(listings().map(({ url }) => url.searchParams.get('folderId')), [null, 'reports', 'reports'])
})

test('folder and file grids stay extra small despite old size preferences', async () => {
  localStorage.setItem('9drive:folder-size', 'lg')
  onTestFinished(() => localStorage.removeItem('9drive:folder-size'))
  const { container } = await mount()
  assert.equal(container.querySelector('.folio-folders')?.dataset.scale, 'xs')
  assert.equal(container.querySelector('.folio-files')?.dataset.scale, 'xs')
  assert.ok(container.querySelector('[aria-label="Folder and file size"], [aria-label="File size"]') === null)
  assert.ok(container.querySelector('[aria-label="Sort folders"]'))
})

test('Starred uses the compact page header and files toolbar', async () => {
  localStorage.setItem('9drive.user', JSON.stringify({ id: 'starred-header-test', name: 'Test', email: 'test@example.invalid' }))
  onTestFinished(() => localStorage.removeItem('9drive.user'))
  const { container } = await mount(undefined, '/starred', [file('guide', 'Guide.pdf')], ['guide'])
  assert.equal(container.querySelector('h1')?.textContent, 'Starred')
  assert.ok(container.querySelector('.folio-hero p') === null)
  const heading = [...container.querySelectorAll('.folio-section')].find(node => node.querySelector('h2')?.textContent === 'Files')
  assert.ok(heading?.querySelector('[aria-label="Sort files"]'))
})

test('Recent shows files across folders newest first without folder controls', async () => {
  const { container, requests, listings } = await mount(undefined, '/recent')
  assert.equal(container.querySelector('h1').textContent, 'Recent')
  assert.match(container.textContent, /Draft\.pdf/)
  assert.match(container.textContent, /Guide\.pdf/)
  assert.equal(container.querySelector('.folio-bytes')?.textContent, '100 B')
  assert.ok(container.querySelector('[aria-label="Show file sizes"]') === null)
  assert.ok(container.querySelector('[aria-label="New folder"]') === null)
  assert.equal(requests.some(({ url }) => url.pathname === '/folders'), false)
  const { searchParams } = listings()[0].url
  assert.equal(searchParams.get('sort'), 'newest')
  assert.equal(searchParams.get('page'), '1')
  for (const key of ['folderId', 'rootOnly', 'folderCounts']) assert.equal(searchParams.has(key), false)
})

test('file sizes stay visible in grid and list, with size sorting only in the dropdown', async () => {
  const { container, search, listings } = await mount()
  const size = () => container.querySelector('.folio-files .folio-bytes')?.textContent
  assert.equal(size(), '100 B')
  assert.ok(container.querySelector('[aria-label="Show file sizes"]') === null)

  onTestFinished(() => localStorage.removeItem('9drive:all-files-view-mode'))
  await click(container, '[aria-label="Show files as list"]')
  assert.ok(container.querySelector('.folio-files.folio-list'))
  assert.equal(size(), '100 B')
  assert.equal([...container.querySelectorAll('.folio-tools button')].some(button => /^Size\b/.test(button.textContent.trim())), false)
  const sort = container.querySelector('select[aria-label="Sort files"]')
  assert.ok(sort)
  assert.deepEqual([...sort.options].map(option => option.value).slice(-2), ['Largest first', 'Smallest first'])
  await act(async () => {
    sort.value = 'Largest first'
    sort.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  assert.equal(search().get('sort'), 'largest')
  assert.equal(listings().at(-1).url.searchParams.get('sort'), 'largest')
})

test('My files uses the shared thumbnail overlays for starred videos without gallery metadata', async () => {
  localStorage.setItem('9drive.user', JSON.stringify({ id: 'thumbnail-test', name: 'Test', email: 'test@example.invalid' }))
  onTestFinished(() => localStorage.removeItem('9drive.user'))
  const video = { ...file('clip', 'Clip.mp4'), mimeType: 'video/mp4', thumbnailVersion: null }
  const { container } = await mount(undefined, '/all-files', [video], ['clip'])
  const thumbnail = container.querySelector('.folio-thumb .file-thumbnail')
  assert.ok(thumbnail)
  assert.equal(thumbnail.dataset.video, 'true')
  assert.equal(thumbnail.dataset.starred, 'true')
  assert.ok(thumbnail.querySelector('.file-thumbnail-video'))
  assert.ok(thumbnail.querySelector('.file-thumbnail-star'))
  assert.equal(thumbnail.querySelector('.file-thumbnail-size')?.textContent, '100 B')
  assert.ok(thumbnail.querySelector('.file-thumbnail-metadata') === null)
})

const pageFixtures = Array.from({ length: 42 }, (_, index) => file(`row-${index}`, `Row-${index}.pdf`))
const pager = 'nav[aria-label="File pages"]'

test('My files uses URL-backed Next and Previous and keeps the selected page as files shift', async () => {
  const { container, rootFiles, search } = await mount(undefined, '/all-files', pageFixtures)
  const status = () => container.querySelector(`${pager} [role="status"]`)?.textContent
  assert.equal(status(), '1–40 of 42 · Page 1 of 2')
  await click(container, `${pager} button:last-child`)
  assert.equal(search().get('page'), '2')
  assert.equal(status(), '41–42 of 42 · Page 2 of 2')
  assert.match(container.textContent, /Row-40\.pdf/)

  rootFiles.unshift(file('new', 'New.pdf'))
  await act(async () => window.dispatchEvent(new window.Event('9drive:upload-completed')))
  assert.equal(search().get('page'), '2')
  assert.equal(status(), '41–43 of 43 · Page 2 of 2')
  assert.match(container.textContent, /Row-39\.pdf/)

  await click(container, `${pager} button:first-child`)
  assert.equal(search().has('page'), false)
  assert.equal(status(), '1–40 of 43 · Page 1 of 2')
})

test('Recent loads its page and sort from a fresh URL, and replaces an out-of-range page after deletions', async () => {
  const { container, rootFiles, search, listings } = await mount(undefined, '/recent?page=2&sort=name', pageFixtures)
  const status = () => container.querySelector(`${pager} [role="status"]`)?.textContent
  assert.equal(status(), '41–43 of 43 · Page 2 of 2')
  assert.equal(listings()[0].url.searchParams.get('sort'), 'name')
  assert.equal(listings()[0].url.searchParams.get('page'), '2')
  rootFiles.splice(35)
  await act(async () => window.dispatchEvent(new window.Event('9drive:upload-completed')))
  assert.equal(search().has('page'), false)
  assert.equal(search().get('sort'), 'name')
  assert.equal(status(), '1–36 of 36 · Page 1 of 1')
})

test('modifier clicks extend selection in display order and select-all leaves editors alone', async () => {
  const { container, folderFiles, search } = await mount()
  for (const id of ['a', 'b', 'c', 'd']) folderFiles.push(file(id, `${id}.pdf`, 'reports'))
  await click(container, 'button[title="Reports"]')
  const cards = container.querySelectorAll('button.folio-open[title*=".pdf"]')
  const boxes = container.querySelectorAll('input[aria-label^="Select "][aria-label$=".pdf"]')
  const checked = () => [...boxes].map(box => box.checked)
  async function modified(node, keys) {
    await act(async () => node.dispatchEvent(new window.MouseEvent('click', { bubbles: true, ...keys })))
  }
  await modified(cards[0], { ctrlKey: true })
  await modified(cards[4], { metaKey: true })
  await modified(boxes[2], { shiftKey: true })
  assert.deepEqual(checked(), [true, false, true, true, true])
  await modified(cards[3], { ctrlKey: true })
  assert.deepEqual(checked(), [true, false, true, false, true])
  assert.equal(search().has('fileId'), false)
  async function selectAll(target) {
    const event = new window.KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true })
    await act(async () => target.dispatchEvent(event))
    return event.defaultPrevented
  }
  const editor = container.appendChild(document.createElement('input'))
  assert.equal(await selectAll(editor), false)
  editor.remove()
  assert.equal(await selectAll(boxes[0]), true)
  assert.equal(await selectAll(document.body), true)
  assert.deepEqual(checked(), [true, true, true, true, true])
})

test('select-all on a large folder leaves the current selection intact and explains the bulk limit', async () => {
  const { container, folderFiles, listings } = await mount()
  for (let index = 0; index < 100; index++) folderFiles.push(file(`extra-${index}`, `Extra ${index}.pdf`, 'reports'))
  await click(container, 'button[title="Reports"]')
  await click(container, 'input[aria-label="Select Draft.pdf"]')
  await act(async () => document.body.dispatchEvent(new window.KeyboardEvent('keydown', {
    key: 'a', ctrlKey: true, bubbles: true, cancelable: true,
  })))
  assert.match(container.textContent, /More than 100 files match/)
  assert.match(container.textContent, /1 selected/)
  assert.ok(listings().every(({ url }) => !url.searchParams.has('idsOnly')))
})

test('clearing file selection permits opening and closing a URL-backed document preview', async () => {
  const { container, search, requests } = await mount()
  const checkbox = '[aria-label="Select Guide.pdf"]'
  await click(container, checkbox)
  assert.equal(container.querySelector(checkbox).checked, true)
  assert.match(container.textContent, /1 selected/)
  assert.equal(search().has('fileId'), false)
  const clearSelection = [...container.querySelectorAll('button')].find(button => button.textContent.trim() === 'Clear')
  assert.ok(clearSelection)
  await act(async () => clearSelection.click())
  assert.equal(container.querySelector(checkbox).checked, false)
  assert.doesNotMatch(container.textContent, /1 selected/)

  await click(container, 'button[title^="Guide.pdf"]')
  assert.equal(search().get('fileId'), 'guide')
  const frame = container.querySelector('dialog[open] object[type="application/pdf"][title="Guide.pdf"]')
  assert.ok(frame)
  assert.equal(new URL(frame.data).pathname, '/fixture-preview')
  assert.deepEqual(requests.filter(({ url }) => url.pathname.endsWith('/preview-token'))
    .map(({ url, method }) => [method, url.pathname]), [['POST', '/files/guide/preview-token']])
  await click(container, 'dialog[open] [aria-label="Close dialog"]')
  assert.equal(search().has('fileId'), false)
  assert.ok(container.querySelector('dialog, iframe, object') === null)
  assert.match(container.textContent, /Guide\.pdf/)
})

async function submitName(field, next) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(field, next)
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  // JSDOM doesn't perform Enter's implicit click on the first submit button.
  const submit = [...field.form.elements].find(control => control.type === 'submit')
  assert.ok(submit)
  await act(async () => submit.click())
}

test('new folder focuses the name and creates with the default submit button', async () => {
  const names = []
  const { container } = await mount((path, body) => {
    names.push(body.name)
    return Response.json({ status: 'ok' })
  })
  await click(container, '[aria-label="New folder"]')
  const field = container.querySelector('dialog[open] input[required]')
  assert.ok(document.activeElement === field)
  await submitName(field, 'Invoices')
  assert.deepEqual(names, ['Invoices'])
  assert.ok(container.querySelector('dialog[open]') === null)
  assert.match(container.textContent, /Folder created/)
})

test('pending folder creation locks dismissal, then allows retry with the original name', async () => {
  const pending = Promise.withResolvers()
  let attempts = 0
  const { container } = await mount(() => ++attempts === 1 ? pending.promise : Response.json({ status: 'ok' }))
  await click(container, '[aria-label="New folder"]')
  const dialog = container.querySelector('dialog[open]')
  const field = dialog.querySelector('input[required]')
  await submitName(field, 'Invoices')
  const submit = dialog.querySelector('button[type="submit"]')
  assert.ok(submit.disabled && submit.querySelector('svg.animate-spin'))
  assert.equal(submit.getAttribute('aria-busy'), 'true')
  assert.ok(dialog.querySelector('[aria-label="Close dialog"]').disabled)
  assert.ok([...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel').disabled)
  await act(async () => {
    submit.click()
    const escape = new window.Event('cancel', { cancelable: true })
    dialog.dispatchEvent(escape)
    assert.ok(escape.defaultPrevented)
    dialog.dispatchEvent(new window.MouseEvent('click', { bubbles: true, clientX: 100 }))
  })
  assert.equal(attempts, 1)
  assert.ok(dialog.open)
  await act(async () => pending.resolve(Response.json({ message: 'Name already taken' }, { status: 409 })))
  assert.ok(dialog.open && !submit.disabled && !field.disabled)
  assert.equal(field.value, 'Invoices')
  assert.ok(dialog.querySelector('[role="alert"]').textContent)
  await submitName(field, 'Invoices 2')
  assert.equal(attempts, 2)
  assert.ok(!dialog.open)
})

test('permanent deletion shows progress on the button, keeps uncertain results open and toasts success', async () => {
  const { TrashPage } = await vite.ssrLoadModule('/src/pages/TrashPage.tsx')
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const originalFrame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = callback => setTimeout(callback, 0)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    container.remove()
    globalThis.requestAnimationFrame = originalFrame
  })
  const pending = Promise.withResolvers()
  let attempts = 0
  const item = { ...file('old', 'Old.pdf'), provider: 'google_drive', connectedAccount: null, deletedAt: date }
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (options.method === 'DELETE') return ++attempts === 1 ? pending.promise : Response.json({ deleted: 1, failed: [] })
    return Response.json({ files: attempts === 2 ? [] : [item] })
  })
  await act(async () => root.render(h(MemoryRouter, null, h(TrashPage))))
  const start = async () => {
    await click(container, '[aria-label="Permanently delete Old.pdf"]')
    const submit = [...container.querySelectorAll('dialog button')].find(button => button.textContent.trim() === 'Delete permanently')
    await act(async () => submit.click())
    return submit
  }
  const submit = await start()
  assert.ok(submit.disabled && submit.querySelector('svg.animate-spin'))
  assert.doesNotMatch(container.textContent, /Deleting files/)
  await act(async () => pending.resolve(Response.json({ deleted: 0, failed: [] })))
  assert.match(container.querySelector('dialog[open] [role="alert"]').textContent, /could not be confirmed/)
  assert.ok(!submit.isConnected)
  await click(container, '[aria-label="Close dialog"]')
  await start()
  assert.ok(!container.querySelector('dialog'))
  assert.match(container.textContent, /Permanently deleted 1 file/)
  assert.ok(container.querySelector('[aria-label="Dismiss notification"]'))
})

test('file and folder renames keep distinct selection, payload and pending behavior', async () => {
  const changes = []
  const pending = Promise.withResolvers()
  const { container } = await mount((path, body) => {
    changes.push({ path, body })
    return changes.length === 1 ? pending.promise : Response.json({ status: 'ok' })
  })
  async function rename(label, next, selection) {
    await click(container, `[aria-label="Open ${label} menu"]`)
    const action = [...container.querySelectorAll('dialog[open] button')].find(button => button.textContent === 'Rename')
    assert.ok(action)
    await act(async () => action.click())
    const field = container.querySelector('dialog[open] input[data-rename]')
    assert.ok(document.activeElement === field)
    assert.equal(field.value.slice(field.selectionStart, field.selectionEnd), selection)
    await submitName(field, next)
  }
  await rename('Guide.pdf', 'Manual.pdf', 'Guide')
  assert.deepEqual(changes[0], { path: '/files/guide', body: { name: 'Manual.pdf' } })
  await click(container, 'dialog[open] [aria-label="Close dialog"]')
  assert.ok(container.querySelector('dialog[open] input[data-rename="file"]'))
  await act(async () => pending.resolve(Response.json({ status: 'ok' })))
  assert.ok(container.querySelector('dialog[open]') === null)
  await rename('Reports', 'Receipts', 'Reports')
  assert.equal(changes[1].path, '/folders/reports')
  assert.equal(changes[1].body.name, 'Receipts')
  assert.deepEqual(Object.keys(changes[1].body).sort(), ['color', 'iconUrl', 'name'])
  assert.ok(container.querySelector('dialog[open]') === null)
})

afterEach(() => mock.restore())
