import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
let dom, vite, act, createElement, createRoot, MemoryRouter, Routes, Route, useLocation, DriveLayout

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test' })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage,
    Element: window.Element, HTMLElement: window.HTMLElement, Node: window.Node,
    Event: window.Event, EventTarget: window.EventTarget, FormData: window.FormData, IS_REACT_ACT_ENVIRONMENT: true })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ default: { act, createElement } } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter, Routes, Route, useLocation } = await import('react-router'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': src, '@people-extension': `${src}/people-extension.ts` } },
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'mock-layout-upload-boundary',
      load(id) {
        if (id === `${src}/context/UploadContext.tsx`) return 'export const useUploadActions = () => globalThis.layoutTestUploads'
        if (id === `${src}/layouts/UploadStatus.tsx`) return 'import { createElement } from "react"; export const UploadStatus = () => createElement("div", { id: "mock-upload-status" })'
      },
    }],
  })
  ;({ DriveLayout } = await vite.ssrLoadModule('/src/layouts/DriveLayout.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

async function mount(initialPath = '/all-files') {
  const calls = []
  const responses = new Map([
    ['/auth/me', { user: { id: 'user', email: 'user@example.test', name: 'User', role: 'user' } }],
    ['/connected-accounts', { accounts: [] }],
    ['/storage/summary', { accounts: [], usedBytes: '0', totalBytes: '0', availableBytes: '0' }],
    ['/storage/breakdown', { photo: '0', video: '0', document: '0' }],
    ['/auth/logout', {}],
  ])
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url).pathname
    assert.ok(responses.has(path), `Unexpected request ${path}`)
    calls.push([path, options.method])
    return Response.json(responses.get(path))
  })
  globalThis.layoutTestUploads = {
    hasPendingUploads: () => true,
    cancelAllUploads: async () => { calls.push(['cancel uploads']); throw new Error('Offline') },
  }
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    container.remove()
    delete globalThis.layoutTestUploads
  })
  const route = (path, label) => createElement(Route, { path, element: createElement('h1', null, label) })
  function SearchResult() {
    const { search } = useLocation()
    return createElement('output', null, search)
  }
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [initialPath] },
    createElement(Routes, null,
      createElement(Route, { element: createElement(DriveLayout) }, route('/all-files', 'Files'), route('/gallery', 'Gallery'),
        createElement(Route, { path: '/search', element: createElement(SearchResult) })),
      route('/login', 'Sign in')))))
  return { calls, container }
}

async function click(container, label) {
  const item = [...container.querySelectorAll('button, a')].find(node => (node.getAttribute('aria-label') ?? node.textContent.trim()) === label)
  assert.ok(item, `Missing control: ${label}`)
  await act(async () => item.click())
}

test('layout shortcuts focus the intended controls and SPA navigation retains upload status', async () => {
  const { container } = await mount()
  const uploadStatus = container.querySelector('#mock-upload-status')
  await click(container, 'Account')
  const avatar = container.querySelector('[aria-label="Account"]')
  await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' })))
  assert.ok(document.activeElement === avatar)
  assert.equal(avatar.getAttribute('aria-expanded'), 'false')
  await act(async () => window.dispatchEvent(new window.KeyboardEvent('keydown', { key: '/' })))
  assert.ok(document.activeElement === container.querySelector('input[name="q"]'))
  await click(container, 'Gallery')
  assert.equal(container.querySelector('h1').textContent, 'Gallery')
  assert.ok(container.querySelector('#mock-upload-status') === uploadStatus)
})

test('pending uploads require confirmation, and cancellation failure does not block logout', async () => {
  const { calls, container } = await mount()
  await click(container, 'Account')
  await click(container, 'Log out')
  assert.ok(container.querySelector('dialog[open]'))
  await click(container, 'Keep uploading')
  assert.ok(container.querySelector('dialog') === null)
  assert.equal(calls.some(([path]) => path === 'cancel uploads' || path === '/auth/logout'), false)
  await click(container, 'Log out')
  await click(container, 'Stop uploads and log out')
  assert.deepEqual(calls.slice(-2), [['cancel uploads'], ['/auth/logout', 'POST']])
  assert.equal(container.querySelector('h1').textContent, 'Sign in')
})

test('search preserves folder and committed filters, discards cancellations, and converts explicitly applied sizes', async () => {
  const { container } = await mount('/search?folderId=fixture-folder&q=hello&kind=image&minSize=0002048')
  const toggle = container.querySelector('[aria-label="Search filters"]')
  const readSearch = () => Object.fromEntries(new URLSearchParams(container.querySelector('output').textContent))
  await click(container, 'Search filters')
  container.querySelector('input[name="minSize"]').value = '3'
  await click(container, 'Cancel')
  assert.ok(document.activeElement === toggle)
  await act(async () => container.querySelector('form[role="search"]').requestSubmit())
  assert.deepEqual(readSearch(), { folderId: 'fixture-folder', q: 'hello', kind: 'image', minSize: '0002048' })
  await click(container, 'Search filters')
  container.querySelector('input[name="minSize"]').value = '1.5'
  await click(container, 'Apply filters')
  assert.deepEqual(readSearch(), { folderId: 'fixture-folder', q: 'hello', kind: 'image', minSize: '1572864' })
  await click(container, 'Search filters')
  await click(container, 'Clear filters')
  assert.deepEqual(readSearch(), { folderId: 'fixture-folder', q: 'hello' })
})

afterEach(() => mock.restore())
