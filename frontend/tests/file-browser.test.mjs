import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
const date = '2025-01-01T00:00:00Z'
let dom, vite, act, h, createRoot, MemoryRouter, Routes, Route, Outlet, useLocation, AllFilesPage

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test' })
  const { window } = dom
  Object.assign(globalThis, {
    window, document: window.document, localStorage: window.localStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    Event: window.Event, EventTarget: window.EventTarget, IS_REACT_ACT_ENVIRONMENT: true,
    AbortController: window.AbortController, AbortSignal: window.AbortSignal,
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
  ;({ AllFilesPage } = await vite.ssrLoadModule('/src/pages/AllFilesPage.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

function file(id, name, folderId = null) {
  return { id, name, folderId, mimeType: 'application/pdf', sizeBytes: '100', createdAt: date, thumbnailVersion: '1' }
}

function Workspace() {
  const { search } = useLocation()
  return h('div', { 'data-route-search': search }, h(Outlet, { context: { accounts: [] } }))
}

async function mount(onMutation) {
  const requests = []
  const folderFiles = [file('draft', 'Draft.pdf', 'reports')]
  const unexpected = []
  spyOn(globalThis, 'fetch').mockImplementation(async (input, { method = 'GET', body } = {}) => {
    const url = new URL(input)
    requests.push({ url, method })
    if (onMutation && (method === 'PATCH' || (method === 'POST' && url.pathname === '/folders'))) {
      return onMutation(url.pathname, JSON.parse(body))
    }
    if (method === 'GET' && url.pathname === '/library/stars') return Response.json({ fileIds: [] })
    if (method === 'GET' && url.pathname === '/folders' && url.searchParams.get('all') === '1') {
      return Response.json({ folders: [{ id: 'reports', name: 'Reports', color: 'blue', updatedAt: date }] })
    }
    if (method === 'GET' && url.pathname === '/files') {
      const files = url.searchParams.has('folderId') ? folderFiles : [file('guide', 'Guide.pdf')]
      return Response.json({ files, total: files.length, nextCursor: null })
    }
    if (method === 'POST' && url.pathname === '/files/guide/preview-token') return Response.json({ path: '/fixture-preview' })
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
  await act(async () => root.render(h(MemoryRouter, { initialEntries: ['/all-files'] },
    h(Routes, null, h(Route, { element: h(Workspace) },
      h(Route, { path: '/all-files', element: h(AllFilesPage) }))))))
  return {
    container, folderFiles, requests,
    search: () => new URLSearchParams(container.firstElementChild.dataset.routeSearch),
    listings: () => requests.filter(({ url }) => url.pathname === '/files'),
  }
}

async function click(container, selector) {
  const control = container.querySelector(selector)
  assert.ok(control, `Missing control: ${selector}`)
  await act(async () => control.click())
}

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
  assert.match(container.textContent, /Guide\.pdf/)
  assert.deepEqual(listings().map(({ url }) => url.searchParams.get('folderId')), [null])
  await click(container, 'button[title="Reports"]')
  assert.equal(search().get('folderId'), 'reports')
  assert.equal(container.querySelector('h1').textContent, 'Reports')
  assert.match(container.textContent, /Draft\.pdf/)
  assert.doesNotMatch(container.textContent, /Guide\.pdf/)

  folderFiles.push(file('uploaded', 'Uploaded.pdf', 'reports'))
  await act(async () => window.dispatchEvent(new window.Event('9drive:upload-completed')))
  assert.match(container.textContent, /Uploaded\.pdf/)
  assert.deepEqual(listings().map(({ url }) => url.searchParams.get('folderId')), [null, 'reports', 'reports'])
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
