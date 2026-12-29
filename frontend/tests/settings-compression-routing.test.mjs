import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MemoryRouter, CompressionWorkersAdmin
let root, container, calls, rejectPatch

const workers = [
  { id: 'builtin', name: 'Built-in', tasks: ['image.compress'], online: true, paused: false },
  { id: 'image-box', name: 'Image box', tasks: ['image.compress'], online: true, paused: false },
  { id: 'video-box', name: 'Video box', tasks: ['video.compress'], online: false, paused: true },
]
const overview = () => ({
  policy: { automatic: true, imageMiB: 5, videoMiB: 100, mode: 'review' },
  workers,
  jobs: [],
  nextCursor: null,
  savedBytes: '0',
})

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  dom.window.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute('open', '')
  }
  dom.window.HTMLDialogElement.prototype.close = function () {
    this.removeAttribute('open')
  }
  globalThis.IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter } = await import('react-router'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ CompressionWorkersAdmin } = await vite.ssrLoadModule(
    '/src/modules/settings/compression-settings.tsx',
  ))
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
})
afterAll(async () => {
  await vite?.close()
  dom?.window.close()
})

const button = (label) =>
  [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === label)

async function choose(select, value) {
  await act(async () => {
    select.value = value
    select.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

async function render(routing) {
  calls = []
  rejectPatch = false
  let currentRouting = routing
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    const path = url.pathname
    const method = options.method || 'GET'
    const body = options.body ? JSON.parse(options.body) : undefined
    calls.push({ path, method, ...(body === undefined ? {} : { body }) })
    if (path.endsWith('/compression/routing')) {
      if (method === 'GET') return Response.json({ routing: currentRouting })
      if (method === 'PATCH') {
        if (rejectPatch) {
          return new Response(JSON.stringify({ message: 'Routing save failed' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        currentRouting = body.routing
        return Response.json({ routing: currentRouting })
      }
    }
    if (path.endsWith('/compression') && method === 'GET') return Response.json(overview())
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(MemoryRouter, null, createElement(CompressionWorkersAdmin)))
  })
  await act(async () => {})
}

test('compression routing edits each task and saves only external specific workers', async () => {
  await render({
    'image.compress': { mode: 'specific', workerId: 'image-box' },
    'video.compress': { mode: 'external-only' },
  })
  const imageMode = container.querySelector('#compression-image-routing')
  const imageWorker = container.querySelector('#compression-image-worker')
  assert.ok(imageMode)
  assert.ok(imageWorker)
  assert.equal(imageMode.value, 'specific')
  assert.deepEqual(
    [...imageWorker.options].map((option) => option.value),
    ['image-box'],
  )
  assert.ok(container.querySelector('#compression-video-worker') === null)

  await choose(imageMode, 'external-only')
  const videoMode = container.querySelector('#compression-video-routing')
  await choose(videoMode, 'specific')
  const videoWorker = container.querySelector('#compression-video-worker')
  assert.ok(videoWorker)
  const videoWorkers = [...videoWorker.options].map((option) => option.value)
  assert.ok(videoWorkers.includes('video-box'))
  assert.equal(videoWorkers.includes('builtin'), false)
  assert.equal(videoWorkers.includes('image-box'), false)
  await choose(videoWorker, 'video-box')
  const save = button('Save routing')
  assert.ok(save)
  await act(async () => save.click())
  const patch = calls.find((call) => call.path === '/compression/routing' && call.method === 'PATCH')
  assert.ok(patch)
  assert.deepEqual(patch.body, {
    routing: {
      'image.compress': { mode: 'external-only' },
      'video.compress': { mode: 'specific', workerId: 'video-box' },
    },
  })
  assert.match(container.textContent, /Compression routing saved/)
})

test('compression routing validates specific workers and keeps the draft after a save error', async () => {
  await render({
    'image.compress': { mode: 'external-only' },
    'video.compress': { mode: 'external-only' },
  })
  const imageMode = container.querySelector('#compression-image-routing')
  await choose(imageMode, 'specific')
  const missingWorkerSave = button('Save routing')
  assert.ok(missingWorkerSave)
  await act(async () => missingWorkerSave.click())
  assert.match(container.textContent, /Choose an external worker/)
  assert.equal(calls.some((call) => call.method === 'PATCH'), false)

  rejectPatch = true
  await choose(container.querySelector('#compression-image-worker'), 'image-box')
  const save = button('Save routing')
  assert.ok(save)
  await act(async () => save.click())
  assert.match(container.textContent, /Routing save failed/)
  assert.equal(container.querySelector('#compression-image-worker').value, 'image-box')
  assert.ok(button('Save routing'))
})
