import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
const fixture = {
  id: 'fixture-key', name: 'Fixture integration', keyPrefix: 'fixture', scopes: ['uploads:write'],
  status: 'active', lastUsedAt: null, expiresAt: null, revokedAt: null, createdAt: '2025-01-01T00:00:00Z',
}
const fakeSecret = 'test-only-secret'
let dom, vite, act, createElement, createRoot, ApiManagementPage, setAuthSession

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test' })
  const { window } = dom
  Object.assign(globalThis, { window, document: window.document, localStorage: window.localStorage,
    HTMLElement: window.HTMLElement, Node: window.Node, Event: window.Event, EventTarget: window.EventTarget,
    FormData: window.FormData, IS_REACT_ACT_ENVIRONMENT: true })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ default: { act, createElement } } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ ApiManagementPage } = await vite.ssrLoadModule('/src/pages/ApiManagementPage.tsx'))
  ;({ setAuthSession } = await vite.ssrLoadModule('/src/lib/auth.ts'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

function signIn(id) {
  setAuthSession({ accessToken: `fixture-access-${id}`, sessionId: `fixture-session-${id}`, user: { id, name: 'Fixture', email: 'fixture@example.test' } })
}

async function mount(respond) {
  signIn('one')
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const path = new URL(url).pathname
    assert.match(path, /^\/api-keys(?:\/fixture-key)?$/)
    return respond(path, options)
  })
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  onTestFinished(async () => { await act(async () => root.unmount()); container.remove() })
  await act(async () => root.render(createElement(ApiManagementPage)))
  return container
}

async function click(container, label) {
  const button = [...container.querySelectorAll('button')].find(node => (node.getAttribute('aria-label') ?? node.textContent.trim()) === label)
  assert.ok(button, `Missing control: ${label}`)
  await act(async () => button.click())
}

async function create(container) {
  await click(container, 'Create API key')
  const field = container.querySelector('input[name="keyName"]')
  assert.ok(document.activeElement === field)
  field.value = `  ${fixture.name}  `
  await click(container, 'Create key')
}

test('a created key is revealed only on demand; closing removes it and revocation requires confirmation', async () => {
  const mutations = []
  const container = await mount((path, options) => {
    if (options.method === undefined) return Response.json({ apiKeys: [] })
    mutations.push([path, options.method, options.body])
    if (options.method === 'POST') return Response.json({ apiKey: fixture, secret: fakeSecret })
    return new Response(null, { status: 204 })
  })
  await create(container)
  assert.equal(container.querySelector('dialog h2').textContent, 'Save your API key')
  assert.doesNotMatch(container.textContent, new RegExp(fakeSecret))
  await click(container, 'Show key')
  assert.equal(container.querySelector('.api-secret code').textContent, fakeSecret)
  await click(container, 'Done')
  assert.doesNotMatch(container.textContent, new RegExp(fakeSecret))
  await click(container, `Revoke ${fixture.name}`)
  await click(container, 'Cancel')
  assert.deepEqual(mutations, [['/api-keys', 'POST', JSON.stringify({ name: fixture.name })]])
  await click(container, `Revoke ${fixture.name}`)
  await click(container, 'Revoke key')
  assert.deepEqual(mutations.at(-1), ['/api-keys/fixture-key', 'DELETE', undefined])
  assert.equal(container.querySelector('.api-key-status').textContent, 'Revoked')
  const toast = container.querySelector('[aria-label="Dismiss notification"]').parentElement
  assert.equal(toast.querySelector('[role="status"]').textContent, 'API key revoked.')
  assert.equal(document.activeElement.id, 'api-key-list-title')
})

test('a session change closes the dialog, aborts a pending create and ignores its late response', async () => {
  const pending = Promise.withResolvers()
  let signal
  let listRequests = 0
  const container = await mount((_path, options) => {
    if (options.method === 'POST') { signal = options.signal; return pending.promise }
    listRequests += 1
    return Response.json({ apiKeys: listRequests === 1 ? [fixture] : [] })
  })
  await create(container)
  assert.equal(container.querySelector('dialog form').getAttribute('aria-busy'), 'true')
  await act(async () => signIn('two'))
  assert.equal(signal.aborted, true)
  assert.ok(container.querySelector('dialog') === null)
  await act(async () => pending.resolve(Response.json({ apiKey: fixture, secret: fakeSecret })))
  assert.equal(listRequests, 2)
  assert.ok(!container.textContent.includes(fixture.name))
  assert.ok(!container.textContent.includes(fakeSecret))
})

test('a failed create announces the error and leaves the form ready to retry', async () => {
  let attempts = 0
  const container = await mount((_path, options) => {
    if (options.method === undefined) return Response.json({ apiKeys: [] })
    attempts += 1
    if (attempts === 1) return Response.json({ code: 'TEST_ERROR', message: 'Fixture error' }, { status: 500 })
    return Response.json({ apiKey: fixture, secret: fakeSecret })
  })
  await create(container)
  assert.match(container.querySelector('dialog [role="alert"]').textContent, /Could not create the API key/)
  assert.equal(container.querySelector('input[name="keyName"]').value.trim(), fixture.name)
  await click(container, 'Create key')
  assert.equal(container.querySelector('dialog h2').textContent, 'Save your API key')
})

afterEach(() => mock.restore())
