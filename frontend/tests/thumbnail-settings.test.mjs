import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MemoryRouter, Panel, root, container, calls
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter } = await import('react-router'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@people-extension': fileURLToPath(new URL('../src/people-extension.ts', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ MediaProcessing: Panel } = await vite.ssrLoadModule('/src/modules/settings/media-settings.tsx'))
})
afterEach(async () => { if (root) await act(async () => root.unmount()); root = undefined; container?.remove() })
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render({ legacy = false, fail = false, beforeRead } = {}) {
  calls = []
  const policy = { imageEnabled: true, videoEnabled: true, backfillActive: false }
  const breakdown = { faceThumbnailsEnabled: true, thumbnailBytes: { total: '6144', images: '1024', videos: '2048', faces: '3072' } }
  globalThis.fetch = async (input, options) => {
    if (options.method === 'PATCH') {
      const patch = JSON.parse(options.body)
      calls.push(patch)
      if (fail) return new Response('{}', { status: 500 })
      Object.assign(policy, patch)
      return new Response(null, { status: 204 })
    }
    if (options.method === 'POST') {
      calls.push(new URL(input, 'https://9drive.test').pathname)
      return new Response(null, { status: 204 })
    }
    if (beforeRead) await beforeRead()
    return Response.json({ policy, outputBytes: 3072, ...(legacy ? {} : breakdown) })
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(Panel))))
}

function action(label) {
  return [...container.querySelectorAll('button')].find(button => button.textContent === label)
}

test('thumbnail loading reserves the switch rows, actions, backfill, and storage summary', async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  await render({ beforeRead: () => pending })
  assert.equal(container.querySelectorAll('.skeleton .thumbnail-generation .policy-row').length, 3)
  assert.equal(container.querySelectorAll('.skeleton .thumbnail-generation .py-3 .skeleton-bone').length, 2)
  assert.ok(container.querySelector('.skeleton .thumbnail-backfill'))
  assert.ok(container.querySelector('.skeleton .processing-storage-summary'))
  assert.equal(container.querySelectorAll('.thumbnail-settings button').length, 0)
  await act(async () => finish())
  assert.ok(!container.querySelector('.thumbnail-settings .skeleton'))
  assert.ok(action('Save thumbnail settings'))
})

test('thumbnail edits are staged, resettable, and saved in one request', async () => {
  await render()
  const switches = container.querySelectorAll('[role="switch"]')
  assert.equal(switches.length, 2)
  assert.equal(container.querySelector('.thumbnail-status').textContent, 'Enabled')
  assert.match(container.textContent, /On when face indexing and People grouping are enabled\. Requires face analysis\./)
  assert.match(container.textContent, /videos, and detected faces/)
  assert.doesNotMatch(container.textContent, /Applies to new uploads|384 px/)
  assert.equal(container.querySelector('.processing-storage-summary strong').textContent, '6.00 KB')
  assert.deepEqual([...container.querySelectorAll('dd')].map(el => el.textContent), ['1.00 KB', '2.00 KB', '3.00 KB'])
  const save = action('Save thumbnail settings')
  const reset = action('Reset changes')
  const [image, video] = switches
  assert.ok(save.disabled && reset.disabled)
  await act(async () => image.click())
  assert.ok(!image.checked && !save.disabled && !reset.disabled)
  await act(async () => image.click())
  assert.ok(image.checked && save.disabled && reset.disabled)
  await act(async () => { image.click(); video.click() })
  assert.deepEqual(calls, [])
  await act(async () => reset.click())
  assert.ok(image.checked && video.checked && save.disabled && reset.disabled)
  assert.deepEqual(calls, [])
  await act(async () => { image.click(); video.click() })
  await act(async () => save.click())
  assert.deepEqual(calls, [{ imageEnabled: false, videoEnabled: false }])
  assert.ok(!image.checked && !video.checked && save.disabled && reset.disabled)
  await act(async () => image.click())
  await act(async () => reset.click())
  assert.ok(!image.checked && !video.checked)
  await act(async () => container.querySelector('.thumbnail-backfill button').click())
  assert.deepEqual(calls, [{ imageEnabled: false, videoEnabled: false }, '/system/media/backfill'])
})

test('a failed save retains the draft and reset restores the saved switch', async () => {
  await render({ legacy: true, fail: true })
  assert.equal(container.querySelector('.processing-storage-summary strong').textContent, '3.00 KB')
  assert.match(container.textContent, /for images and videos/)
  const toggle = container.querySelector('[role="switch"]')
  const save = action('Save thumbnail settings')
  await act(async () => toggle.click())
  assert.deepEqual(calls, [])
  await act(async () => save.click())
  assert.deepEqual(calls, [{ imageEnabled: false }])
  assert.equal(toggle.checked, false)
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.equal(save.disabled, false)
  assert.match(container.textContent, /Could not save thumbnail settings/)
  await act(async () => action('Reset changes').click())
  assert.ok(toggle.checked && save.disabled)
})
