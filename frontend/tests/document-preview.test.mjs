import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
let dom, vite, act, createElement, createRoot, DocumentPreview

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test' })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    Event: window.Event, EventTarget: window.EventTarget, IS_REACT_ACT_ENVIRONMENT: true })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ default: { act, createElement } } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ DocumentPreview } = await vite.ssrLoadModule('/src/modules/files/document-preview.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

function mount() {
  const requests = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => new Promise(resolve => {
    requests.push({ path: new URL(url).pathname, ...options, resolve })
  }))
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  onTestFinished(async () => { await act(async () => root.unmount()); container.remove() })
  const show = (id, kind) => act(async () => root.render(createElement(DocumentPreview, {
    previewFile: id ? { id, name: id } : undefined, selectedKind: kind, onClose() {},
  })))
  const respond = (request, path) => act(async () => request.resolve(Response.json({ path })))
  const available = request => act(async () => request.resolve(Response.json({ available: true })))
  return { show, respond, available, requests, frame: () => container.querySelector('iframe, object'), container }
}

test('switching document identity aborts the old request and never paints its capability', async () => {
  const { show, respond, available, requests, frame, container } = mount()
  await show('old/file', 'document')
  await available(requests[0])
  assert.equal(requests[1].method, 'POST')
  assert.equal(requests[1].path, '/files/old%2Ffile/preview-token')
  await show('new', 'office')
  assert.equal(requests[1].signal.aborted, true)
  await respond(requests[1], '/fixture-expired')
  assert.ok(frame() === null)
  await available(requests[2])
  await respond(requests[3], '/fixture-current')
  assert.equal(frame().title, 'new')
  const office = new URL(frame().src)
  assert.equal(office.origin, 'https://view.officeapps.live.com')
  assert.equal(new URL(office.searchParams.get('src')).pathname, '/fixture-current')
  assert.equal(frame().getAttribute('sandbox'), 'allow-scripts')
  assert.equal(frame().getAttribute('referrerpolicy'), 'no-referrer')
  const fallback = container.querySelector('a[target="_blank"]')
  assert.equal(fallback.href, office.href)
  assert.equal(fallback.rel, 'noopener noreferrer')
  await show('new', 'document')
  assert.ok(frame() === null)
  await respond(requests[4], '/fixture-pdf')
  assert.equal(frame().type, 'application/pdf')
  assert.equal(new URL(frame().data).pathname, '/fixture-pdf')
  assert.equal(frame().querySelector('a').rel, 'noopener noreferrer')
  await show(undefined, null)
  assert.ok(frame() === null)
  await show('new', 'document')
  assert.equal(requests.length, 7)
  assert.ok(frame() === null)
})

test('the preview grant starts in parallel but cannot open a document before availability succeeds', async () => {
  const { show, respond, requests, frame, container } = mount()
  await show('pending', 'document')
  assert.deepEqual(requests.map(request => request.path), ['/files/pending/availability', '/files/pending/preview-token'])
  await respond(requests[1], '/fixture-early')
  assert.ok(frame() === null)
  await act(async () => requests[0].resolve(Response.json({ available: false })))
  assert.match(container.textContent, /File unavailable/)
  assert.ok(frame() === null)
  await act(async () => [...container.querySelectorAll('button')].find(button => /retry|try again/i.test(button.textContent)).click())
  await act(async () => requests[2].resolve(Response.json({ available: true })))
  assert.ok(frame() === null)
  await respond(requests[3], '/fixture-retried')
  assert.equal(new URL(frame().data).pathname, '/fixture-retried')
})

test('unsupported documents never request a token and failed previews never mount a frame', async () => {
  const { show, available, requests, frame, container } = mount()
  await show('unsupported', null)
  await available(requests[0])
  assert.match(container.textContent, /Preview not available/)
  assert.equal(requests.length, 1)
  await show('denied', 'document')
  await available(requests[1])
  await act(async () => requests[2].resolve(Response.json({ message: 'Unavailable' }, { status: 403 })))
  assert.match(container.querySelector('[role="alert"]').textContent, /Unavailable/)
  assert.ok(frame() === null)
})

afterEach(() => mock.restore())
