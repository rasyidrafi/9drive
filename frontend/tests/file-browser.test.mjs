import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
const date = '2025-01-01T00:00:00Z'
let dom, vite, act, h, createRoot, MemoryRouter, Routes, Route, Outlet, useLocation, AllFilesPage

before(async () => {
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

after(async () => { await vite?.close(); dom?.window.close() })

function file(id, name, folderId = null) {
  return { id, name, folderId, mimeType: 'application/pdf', sizeBytes: '100', createdAt: date, thumbnailVersion: '1' }
}

function Workspace() {
  const { search } = useLocation()
  return h('div', { 'data-route-search': search }, h(Outlet, { context: { accounts: [] } }))
}

async function mount(t, onRename) {
  const requests = []
  const folderFiles = [file('draft', 'Draft.pdf', 'reports')]
  const unexpected = []
  t.mock.method(globalThis, 'fetch', async (input, { method = 'GET', body } = {}) => {
    const url = new URL(input)
    requests.push({ url, method })
    if (method === 'PATCH' && onRename) return onRename(url.pathname, JSON.parse(body))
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
  t.after(async () => {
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

test('folder navigation scopes listing requests and upload completion refreshes that folder', async t => {
  const { container, folderFiles, search, listings } = await mount(t)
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

test('clearing file selection permits opening and closing a URL-backed document preview', async t => {
  const { container, search, requests } = await mount(t)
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

test('file and folder renames keep distinct selection, payload and pending behavior', async t => {
  const changes = []
  const pending = Promise.withResolvers()
  const { container } = await mount(t, (path, body) => {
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
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    await act(async () => {
      setter.call(field, next)
      field.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    await act(async () => field.form.requestSubmit())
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
