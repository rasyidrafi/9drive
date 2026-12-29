import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MemoryRouter, ProcessingWorkersDashboard
let root, container, calls

const timestamp = '2026-01-01T00:00:00.000Z'
const tasks = [
  'image.rendition',
  'video.rendition',
  'video.frame',
  'ai.preview',
  'people.thumbnail',
  'people.grouping',
]

const baseWorkers = () => [
  {
    id: 'external-image',
    name: 'Image box',
    status: 'active',
    managed: false,
    createdAt: timestamp,
    lastSeenAt: timestamp,
    media: null,
    compression: null,
    ai: null,
    processing: {
      grants: ['image.rendition', 'video.frame'],
      advertisedTasks: ['image.rendition', 'video.frame'],
      online: true,
      heartbeatAt: timestamp,
      concurrency: 2,
      resources: { cpu: 8, memory: '16 GiB', accelerators: ['cuda'] },
      capabilities: { encoders: ['libsvtav1'], formats: ['mp4'] },
    },
  },
  {
    id: 'external-video',
    name: 'Video box',
    status: 'paused',
    managed: false,
    createdAt: timestamp,
    lastSeenAt: timestamp,
    media: null,
    compression: null,
    ai: null,
    processing: {
      grants: ['video.rendition'],
      advertisedTasks: [],
      online: false,
      heartbeatAt: timestamp,
      concurrency: 1,
      resources: null,
      capabilities: null,
    },
  },
  {
    id: 'media-only',
    name: 'Thumbnail box',
    status: 'active',
    managed: false,
    createdAt: timestamp,
    lastSeenAt: timestamp,
    media: { online: true },
    compression: null,
    ai: null,
    processing: null,
  },
]

const baseRegistry = () => ({
  builtin: {
    media: { online: true },
    compression: { online: true },
    processing: {
      online: true,
      heartbeatAt: timestamp,
      concurrency: 1,
      advertisedTasks: ['image.rendition', 'video.rendition'],
      resources: { cpu: 4 },
      capabilities: { encoders: ['av1'] },
    },
  },
  workers: baseWorkers(),
  readiness: { mode: 'external-only', tasks: [
    { task: 'people.grouping', ready: false, reason: 'Missing eligible worker' },
    { task: 'image.classification', ready: true, reason: null },
  ] },
})

const baseRouting = () => ({
  'image.rendition': { mode: 'external-only' },
  'video.rendition': { mode: 'external-only' },
  'video.frame': { mode: 'external-only' },
  'ai.preview': { mode: 'external-only' },
  'people.thumbnail': { mode: 'external-only' },
  'people.grouping': { mode: 'external-only' },
})

const baseOverview = () => ({
  tasks,
  routing: baseRouting(),
  jobs: [
    {
      id: 'job-running',
      task: 'video.frame',
      status: 'running',
      workerId: 'external-image',
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: null,
      progressPercent: 42,
      etaSeconds: 90,
      errorCode: null,
    },
    {
      id: 'job-failed',
      task: 'people.grouping',
      status: 'failed',
      workerId: 'external-video',
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: '2026-01-01T00:02:00.000Z',
      progressPercent: null,
      etaSeconds: null,
      errorCode: 'MODEL_TIMEOUT',
    },
    {
      id: 'job-done',
      task: 'image.rendition',
      status: 'completed',
      workerId: 'builtin',
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: timestamp,
      progressPercent: 100,
      etaSeconds: 0,
      errorCode: null,
    },
  ],
  stats: [
    { task: 'image.rendition', completed: 4, failed: 0, averageSeconds: 12 },
    { task: 'video.frame', completed: 3, failed: 2, averageSeconds: 65.5 },
  ],
})

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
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
  ;({ ProcessingWorkersDashboard } = await vite.ssrLoadModule(
    '/src/modules/settings/processing-workers-dashboard.tsx',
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

async function setInputValue(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    setter.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

async function render({ rejectPatch = false, failState = { fail: false }, readiness = baseRegistry().readiness, initialOverview = baseOverview() } = {}) {
  calls = []
  let registry = { ...baseRegistry(), readiness }
  let overview = initialOverview
  globalThis.fetch = async (input, request = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    const path = url.pathname.replace(/^\/api\//, '/') + url.search
    const method = request.method || 'GET'
    const body = request.body ? JSON.parse(request.body) : undefined
    calls.push({
      path,
      method,
      ...(body === undefined ? {} : { body }),
      cache: request.cache,
    })
    if (path === '/system/workers?activity=recent' && method === 'GET') {
      if (failState.fail) {
        return new Response(JSON.stringify({ message: 'Dashboard unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return Response.json(registry)
    }
    if (path === '/system/workers/processing' && method === 'GET') {
      if (failState.fail) {
        return new Response(JSON.stringify({ message: 'Dashboard unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return Response.json(overview)
    }
    if (path === '/system/workers/processing' && method === 'POST') {
      return Response.json({ token: 'processing-token-once' }, { status: 201 })
    }
    if (
      path.startsWith('/system/workers/processing/') &&
      path.endsWith('/revoke') &&
      method === 'POST'
    ) {
      return new Response(null, { status: 204 })
    }
    if (path === '/system/workers/processing/routing' && method === 'PATCH') {
      if (rejectPatch) {
        return new Response(JSON.stringify({ message: 'Routing save failed' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      overview = { ...overview, routing: body.routing }
      return Response.json({ routing: overview.routing })
    }
    return new Response('{}', {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    })
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => {
    root.render(createElement(MemoryRouter, null, createElement(ProcessingWorkersDashboard)))
  })
  await act(async () => {})
}

test('processing dashboard renders resources, performance, running progress and failures', async () => {
  await render()
  const registryCall = calls.find((call) => call.path === '/system/workers?activity=recent' && call.method === 'GET')
  const overviewCall = calls.find(
    (call) => call.path === '/system/workers/processing' && call.method === 'GET',
  )
  assert.ok(registryCall)
  assert.ok(overviewCall)
  assert.equal(registryCall.cache, 'no-store')
  assert.equal(overviewCall.cache, 'no-store')
  assert.match(container.textContent, /Image box/)
  assert.match(container.textContent, /Video box/)
  assert.doesNotMatch(container.textContent, /Built-in worker/)
  assert.match(container.textContent, /Thumbnail box · Thumbnails/)
  assert.match(container.textContent, /external worker/ )
  assert.match(container.textContent, /People merge proposals: Not ready — Missing eligible worker/)
  assert.match(container.textContent, /image.classification: Ready/)
  assert.doesNotMatch(container.textContent, /Managed Cloud/)
  assert.ok(!container.querySelector('button[aria-label="Revoke Thumbnail box"]'))
  assert.match(container.textContent, /16 GiB/)
  assert.match(container.textContent, /cuda/)
  assert.match(container.textContent, /libsvtav1/)
  assert.match(container.textContent, /4 completed/)
  assert.match(container.textContent, /2 failed/)
  assert.match(container.textContent, /42%/)
  assert.match(container.textContent, /ETA ~1m 30s left/)
  assert.match(container.textContent, /MODEL_TIMEOUT/)
  assert.match(container.textContent, /Worker Video box/)
  const progress = container.querySelector('[role="progressbar"]')
  assert.ok(progress)
  assert.equal(progress.getAttribute('aria-valuenow'), '42')
  assert.equal(container.querySelector('#processing-image-rendition-routing').value, 'external-only')
  assert.equal(container.querySelector('#processing-video-rendition-routing').value, 'external-only')
  assert.equal(container.querySelectorAll('.settings-processing-routing select').length, 6)
})

test('exhausted recovery appears as a failure in worker activity', async () => {
  const overview = baseOverview()
  overview.jobs[1] = { ...overview.jobs[1], task: 'video.compress', status: 'skipped', errorCode: 'RECOVERY_EXHAUSTED' }
  await render({ initialOverview: overview })
  const badge = [...container.querySelectorAll('.settings-processing-badge')].find(node => node.textContent.trim() === 'Recovery failed')
  assert.ok(badge)
  assert.equal(badge.getAttribute('data-status'), 'failed')
  assert.match(container.textContent, /RECOVERY_EXHAUSTED/)
})

test('dashboard does not claim readiness when diagnostics are unavailable', async () => {
  await render({ readiness: null })
  assert.match(container.textContent, /Readiness information is unavailable/)
})

test('processing registration confirms sensitive grants and shows the token once', async () => {
  await render()
  const register = button('Register worker')
  assert.ok(register)
  await act(async () => register.click())
  let dialog = container.querySelector('dialog')
  assert.ok(dialog)
  const nameInput = dialog.querySelector('input[required]')
  assert.ok(nameInput)
  await setInputValue(nameInput, 'GPU box')
  const taskBox = dialog.querySelector('input[type="checkbox"][value="image.rendition"]')
  assert.ok(taskBox)
  await act(async () => taskBox.click())
  const submit = () =>
    [...dialog.querySelectorAll('button')].find(
      (node) => node.textContent.trim() === 'Register worker',
    )
  assert.ok(submit())
  await act(async () => submit().click())
  assert.equal(
    calls.some(
      (call) => call.method === 'POST' && call.path === '/system/workers/processing',
    ),
    false,
  )
  assert.match(
    dialog.textContent,
    /Confirm that you trust this worker and approve access to sensitive original media/,
  )
  const trusted = dialog.querySelector('input[name="trusted"]')
  assert.ok(trusted)
  const trustLabel = dom.window.document.getElementById(trusted.getAttribute('aria-labelledby'))
  const trustDescription = dom.window.document.getElementById(trusted.getAttribute('aria-describedby'))
  assert.equal(trustLabel?.textContent.trim(), 'Trust this worker and confirm sensitive grants')
  assert.match(trustDescription?.textContent ?? '', /for the selected tasks/)
  await act(async () => trusted.click())
  await act(async () => submit().click())
  const post = calls.find(
    (call) => call.method === 'POST' && call.path === '/system/workers/processing',
  )
  assert.ok(post)
  assert.deepEqual(post.body, {
    name: 'GPU box',
    tasks: ['image.rendition'],
    trusted: true,
  })
  assert.equal(post.cache, 'no-store')
  dialog = container.querySelector('dialog')
  assert.ok(dialog)
  const tokenInput = container.querySelector('#processing-worker-token')
  assert.ok(tokenInput)
  assert.equal(tokenInput.value, 'processing-token-once')
  assert.match(dialog.textContent, /Worker registered/)
  assert.match(dialog.textContent, /one-time token/)
  await act(async () => button('Done').click())
  assert.ok(container.querySelector('#processing-worker-token') === null)
  assert.equal(container.innerHTML.includes('processing-token-once'), false)
})

test('processing worker revoke confirms and posts an empty body', async () => {
  await render()
  const revoke = container.querySelector('button[aria-label="Revoke Image box"]')
  assert.ok(revoke)
  await act(async () => revoke.click())
  const dialog = container.querySelector('dialog')
  assert.ok(dialog)
  assert.equal(
    calls.some((call) => call.method === 'POST' && call.path.endsWith('/revoke')),
    false,
  )
  const confirm = [...dialog.querySelectorAll('button')].find(
    (node) => node.textContent.trim() === 'Revoke worker',
  )
  assert.ok(confirm)
  await act(async () => confirm.click())
  const revokeCall = calls.find(
    (call) =>
      call.method === 'POST' &&
      call.path === '/system/workers/processing/external-image/revoke',
  )
  assert.ok(revokeCall)
  assert.deepEqual(revokeCall.body, {})
  assert.ok(container.querySelector('button[aria-label="Revoke Image box"]') === null)
  assert.match(container.textContent, /Image box revoked/)
})

test('processing routing validates specific workers and saves all task rules', async () => {
  await render()
  const imageMode = container.querySelector('#processing-image-rendition-routing')
  assert.ok(imageMode)
  await choose(imageMode, 'specific')
  const imageWorker = container.querySelector('#processing-image-rendition-worker')
  assert.ok(imageWorker)
  const options = [...imageWorker.options].map((option) => option.value)
  assert.ok(options.includes('external-image'))
  assert.equal(options.includes('builtin'), false)
  assert.equal(options.includes('external-video'), false)
  const save = button('Save routing')
  assert.ok(save)
  await act(async () => save.click())
  assert.match(container.textContent, /Choose an external worker for Image renditions/)
  assert.equal(calls.some((call) => call.method === 'PATCH'), false)
  await choose(imageWorker, 'external-image')
  await act(async () => button('Save routing').click())
  const patch = calls.find(
    (call) =>
      call.path === '/system/workers/processing/routing' && call.method === 'PATCH',
  )
  assert.ok(patch)
  assert.deepEqual(patch.body, {
    routing: {
      ...baseRouting(),
      'image.rendition': { mode: 'specific', workerId: 'external-image' },
    },
  })
  assert.match(container.textContent, /Processing routing saved/)
})

test('processing routing keeps the draft after a save failure', async () => {
  await render({ rejectPatch: true })
  await choose(container.querySelector('#processing-image-rendition-routing'), 'specific')
  await choose(container.querySelector('#processing-image-rendition-worker'), 'external-image')
  await act(async () => button('Save routing').click())
  assert.match(container.textContent, /Routing save failed/)
  assert.equal(
    container.querySelector('#processing-image-rendition-worker').value,
    'external-image',
  )
  assert.ok(button('Save routing'))
})

test('stale dashboard keeps last data and pauses writes when refresh fails', async () => {
  const failState = { fail: false }
  await render({ failState })
  failState.fail = true
  await act(async () => button('Refresh').click())
  await act(async () => {})
  assert.match(container.textContent, /Image box/)
  assert.match(container.textContent, /Showing the last known values/)
  const revoke = container.querySelector('button[aria-label="Revoke Image box"]')
  assert.ok(revoke)
  assert.equal(revoke.disabled, true)
  assert.equal(button('Register worker').disabled, true)
  failState.fail = false
  const retry = button('Retry')
  assert.ok(retry)
  await act(async () => retry.click())
  await act(async () => {})
  assert.doesNotMatch(container.textContent, /Showing the last known values/)
  assert.equal(
    container.querySelector('button[aria-label="Revoke Image box"]').disabled,
    false,
  )
})
