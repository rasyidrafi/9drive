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

async function render() {
  calls = []; responses = []
  globalThis.fetch = (_input, options) => { calls.push(JSON.parse(options.body)); return responses.shift()?.promise ?? Promise.resolve(Response.json({})) }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(createElement(Panel, { visible: true, policy: initial, setPolicy() {}, readBlocked: false,
    savedBytes: '150', savedImageBytes: '100', savedVideoBytes: '50' })))
}
async function changeInput(input, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}

test('serializes rapid edits and retains the newest setting after an earlier request', async () => {
  await render()
  const first = Promise.withResolvers(); responses.push(first)
  const toggle = container.querySelector('[role="switch"]')
  await act(async () => toggle.click())
  const mode = container.querySelector('select')
  await act(async () => { mode.value = 'replace'; mode.dispatchEvent(new Event('change', { bubbles: true })) })
  assert.equal(calls.length, 1)
  await act(async () => first.resolve(Response.json({})))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], { ...initial, automatic: false, mode: 'replace' })
  assert.match(container.textContent, /Verified files permanently replace originals/)
})

test('invalid thresholds are not saved and do not block switches', async () => {
  await render()
  await changeInput(container.querySelector('input[aria-label="Images"]'), '')
  assert.equal(calls.length, 0)
  await act(async () => container.querySelector('[role="switch"]').click())
  assert.deepEqual(calls[0], { ...initial, automatic: false })
  await changeInput(container.querySelector('input[aria-label="Images"]'), '12')
  assert.equal(calls[1].imageMiB, 12)
  assert.match(container.textContent, /Space saved/)
})

test('a failed write retains the draft and can be retried', async () => {
  await render()
  const failed = Promise.withResolvers(); responses.push(failed)
  await act(async () => container.querySelector('[role="switch"]').click())
  await act(async () => failed.resolve(new Response('{}', { status: 500 })))
  assert.equal(container.querySelector('[role="switch"]').checked, false)
  const retry = [...container.querySelectorAll('button')].find(button => button.textContent.includes('Retry saving'))
  assert.ok(retry)
  await act(async () => retry.click())
  assert.deepEqual(calls[1], calls[0])
})

test('a newer edit is sent even if the preceding request fails', async () => {
  await render()
  const first = Promise.withResolvers(); responses.push(first)
  await act(async () => container.querySelector('[role="switch"]').click())
  await changeInput(container.querySelector('input[aria-label="Images"]'), '20')
  await act(async () => first.resolve(new Response('{}', { status: 500 })))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[1], { ...initial, automatic: false, imageMiB: 20 })
})
