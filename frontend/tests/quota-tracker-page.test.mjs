import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const accounts = [
  { id: 'backup', displayName: 'Backup', provider: 's3' },
  { id: 'archive', displayName: 'Archive', provider: 's3' },
  { id: 'drive', displayName: 'Drive', provider: 'google_drive' },
].map((account, index) => ({
  ...account,
  email: `${account.id}@example.test`,
  status: 'active',
  createdAt: `2026-01-0${index + 1}T00:00:00Z`,
  storageAccount: { totalBytes: '100', usedBytes: '25', availableBytes: '75', lastSyncedAt: null },
}))

let dom, vite, createElement, act, createRoot, MemoryRouter, QuotaTrackerPage
let container, root, patches, unexpected
const originalFetch = globalThis.fetch

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
  })
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter } = await import('react-router'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ QuotaTrackerPage } = await vite.ssrLoadModule('/src/pages/QuotaTrackerPage.tsx'))
})

afterEach(async () => {
  try {
    if (root) await act(async () => root.unmount())
    assert.deepEqual(unexpected, [])
  } finally {
    root = undefined
    container?.remove()
    globalThis.fetch = originalFetch
  }
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render({ routingUnavailable = false, pendingRouting, connect } = {}) {
  patches = []
  unexpected = []
  let policy = { mode: 'most_available', priorityAccountIds: ['drive'] }
  globalThis.fetch = async (input, options = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    const request = `${options.method ?? 'GET'} ${url.pathname}${url.search}`
    switch (request) {
      case 'GET /connected-accounts/google/connect-url': return connect(options.signal)
      case 'GET /connected-accounts': return Response.json({ accounts })
      case 'GET /storage/routing-policy':
        if (pendingRouting) return pendingRouting(options.signal)
        if (!routingUnavailable) return Response.json({ policy })
        routingUnavailable = false
        return Response.json({ message: 'Upload routing is temporarily unavailable.' }, { status: 503 })
      case 'PATCH /storage/routing-policy':
        policy = JSON.parse(options.body)
        patches.push(policy)
        return Response.json({ policy })
      default:
        unexpected.push(request)
        throw new Error(`Unexpected request: ${request}`)
    }
  }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(QuotaTrackerPage))))
}

function select(label) {
  const field = [...container.querySelectorAll('label')].find(node => node.textContent.trim().startsWith(label))
  assert.equal(field?.control?.tagName, 'SELECT', `Missing ${label} selector`)
  return field.control
}

async function choose(label, value) {
  const field = select(label)
  await act(async () => {
    field.value = value
    field.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
}

function button(label) {
  const control = [...container.querySelectorAll('button')]
    .find(node => (node.getAttribute('aria-label') ?? node.textContent.trim()) === label)
  assert.ok(control, `Missing ${label} button`)
  return control
}

const quotaAccounts = () => [...container.querySelectorAll('ul button[aria-expanded]')].map(node => node.textContent.trim())
const routingOrder = () => [...container.querySelectorAll('ol[aria-label="Upload account order"] h3')].map(node => node.textContent)

test('filters rendered quota accounts by provider and account, resetting the account on provider change', async () => {
  await render()
  container.querySelector('summary').click()
  assert.deepEqual(quotaAccounts(), ['Backup', 'Archive', 'Drive'])

  await choose('Provider', 's3')
  assert.deepEqual(quotaAccounts(), ['Backup', 'Archive'])
  assert.deepEqual([...select('Account').options].map(option => option.value), ['', 'backup', 'archive'])

  await choose('Account', 'archive')
  assert.deepEqual(quotaAccounts(), ['Archive'])

  await choose('Provider', '')
  assert.equal(select('Account').value, '')
  assert.deepEqual(quotaAccounts(), ['Backup', 'Archive', 'Drive'])
})

test('changing routing mode and moving an account both ways saves the rendered priority order', async () => {
  await render()
  assert.equal(select('Routing mode').value, 'most_available')
  assert.deepEqual(routingOrder(), [])

  await choose('Routing mode', 'priority')
  assert.equal(select('Routing mode').value, 'priority')
  assert.deepEqual(routingOrder(), ['Drive', 'Backup', 'Archive'])
  assert.equal(button('Move Drive up').disabled, true)
  assert.equal(button('Move Archive down').disabled, true)

  await act(async () => button('Move Backup up').click())
  assert.deepEqual(routingOrder(), ['Backup', 'Drive', 'Archive'])
  await act(async () => button('Move Backup down').click())
  assert.deepEqual(routingOrder(), ['Drive', 'Backup', 'Archive'])
  assert.deepEqual(patches, [
    { mode: 'priority', priorityAccountIds: ['drive'] },
    { mode: 'priority', priorityAccountIds: ['backup', 'drive', 'archive'] },
    { mode: 'priority', priorityAccountIds: ['drive', 'backup', 'archive'] },
  ])
})

test('a failed routing load shows an error without hiding accounts and can be retried', async () => {
  await render({ routingUnavailable: true })
  assert.equal(container.querySelector('[role="alert"]')?.textContent, 'Upload routing is temporarily unavailable.')
  assert.deepEqual(quotaAccounts(), ['Backup', 'Archive', 'Drive'])

  await act(async () => button('Retry routing').click())
  assert.ok(container.querySelector('[role="alert"]') === null)
  assert.equal(select('Routing mode').value, 'most_available')
})

test('unmount aborts an outstanding routing load without blocking the account list', async () => {
  let signal
  await render({ pendingRouting: requestSignal => {
    signal = requestSignal
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  } })
  assert.deepEqual(quotaAccounts(), ['Backup', 'Archive', 'Drive'])
  assert.equal(signal.aborted, false)
  await act(async () => root.unmount())
  root = undefined
  assert.equal(signal.aborted, true)
})


test('leaving storage cancels pending Google authorization instead of navigating a stale popup', async () => {
  let signal
  const response = Promise.withResolvers()
  const popup = { document: { querySelector: () => null }, location: { assign: mock() }, close: mock() }
  spyOn(window, 'open').mockImplementation(() => popup)
  await render({ connect: requestSignal => { signal = requestSignal; return response.promise } })
  await act(async () => button('Connect Google Drive').click())
  const connecting = button('Connect Google Drive')
  assert.equal(connecting.disabled, true)
  assert.equal(connecting.getAttribute('aria-busy'), 'true')
  await act(async () => root.unmount())
  root = undefined
  await act(async () => response.resolve(Response.json({ url: 'https://accounts.example.test/authorize' })))
  assert.equal(popup.location.assign.mock.calls.length, 0)
  assert.equal(signal?.aborted, true)
  assert.equal(popup.close.mock.calls.length, 1)
})

afterEach(() => mock.restore())
