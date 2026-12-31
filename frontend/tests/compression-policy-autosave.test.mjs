import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, Panel, root, container, calls, responses
const initial = { automatic: true, imageMiB: 5, videoMiB: 100, mode: 'review' }
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ CompressionPolicyPanel: Panel } = await vite.ssrLoadModule('/src/modules/settings/compression-policy-panel.tsx'))
})
afterEach(async () => { if (root) await act(async () => root.unmount()); root = undefined; container?.remove() })
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render(workers = []) {
  calls = []; responses = []
  globalThis.fetch = (_input, options) => { calls.push(JSON.parse(options.body)); return responses.shift()?.promise ?? Promise.resolve(Response.json({})) }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(createElement(Panel, { visible: true, workers, policy: initial, setPolicy() {}, readBlocked: false,
    savedBytes: '150', savedImageBytes: '100', savedVideoBytes: '50' })))
}
async function changeInput(input, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}

const button = text => [...container.querySelectorAll('button')].find(item => item.textContent.includes(text))

test('edits are saved together only on explicit save', async () => {
  await render()
  await act(async () => container.querySelector('[role="switch"]').click())
  const mode = container.querySelector('select')
  await act(async () => { mode.value = 'replace'; mode.dispatchEvent(new Event('change', { bubbles: true })) })
  assert.equal(calls.length, 0)
  assert.match(container.textContent, /replaces the original, which is then deleted/)
  await act(async () => button('Save compression settings').click())
  assert.deepEqual(calls[0], { ...initial, automatic: false, mode: 'replace', confirmDeleteOriginal: true })
})

test('invalid thresholds prevent saving until corrected', async () => {
  await render()
  await changeInput(container.querySelector('input[aria-label="Images"]'), '')
  await act(async () => container.querySelector('[role="switch"]').click())
  assert.equal(button('Save compression settings').disabled, true)
  assert.equal(calls.length, 0)
  await changeInput(container.querySelector('input[aria-label="Images"]'), '12')
  await act(async () => button('Save compression settings').click())
  assert.deepEqual(calls[0], { ...initial, automatic: false, imageMiB: 12 })
  assert.match(container.textContent, /Space saved/)
})

test('a failed save retains the draft for retry', async () => {
  await render()
  const failed = Promise.withResolvers(); responses.push(failed)
  await act(async () => container.querySelector('[role="switch"]').click())
  await act(async () => button('Save compression settings').click())
  assert.equal(container.querySelector('fieldset').disabled, true)
  await act(async () => failed.resolve(new Response('{}', { status: 500 })))
  assert.equal(container.querySelector('[role="switch"]').checked, false)
  await act(async () => button('Save compression settings').click())
  assert.deepEqual(calls[1], calls[0])
})

test('reset discards edits without a request', async () => {
  await render()
  await act(async () => container.querySelector('[role="switch"]').click())
  await changeInput(container.querySelector('input[aria-label="Images"]'), '20')
  await act(async () => button('Reset changes').click())
  assert.equal(container.querySelector('[role="switch"]').checked, true)
  assert.equal(container.querySelector('input[aria-label="Images"]').value, '5')
  assert.equal(calls.length, 0)
})

test('profile choices stay with their workers when priority changes', async () => {
  const profiles = [{ id: 'default', title: 'Balance', description: 'Fast' }, { id: 'efficient', title: 'Efficient', description: 'Save space' }]
  await render(['A', 'B'].map(id => ({ id, name: id, online: true, tasks: ['video.compress'], profiles })))
  const pick = container.querySelector('[aria-label="Compression profile for B"]')
  await act(async () => { pick.value = 'efficient'; pick.dispatchEvent(new Event('change', { bubbles: true })) })
  await act(async () => container.querySelector('[aria-label="Move B up"]').click())
  assert.equal(container.querySelector('.compression-worker-choice select').value, 'efficient')
  const dropdowns = [...container.querySelectorAll('.policy-mode select, .compression-worker-choice select')]
  assert.ok(dropdowns.length > 1)
  assert.ok(dropdowns.every(select => select.dataset.variant === 'sm' && select.dataset.width === 'normal'))
  await act(async () => button('Save compression settings').click())
  assert.deepEqual(calls[0].preferences, [{ workerId: 'B', profileId: 'efficient' }, { workerId: 'A', profileId: 'default' }])
})
