import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
const createdAt = '2026-01-01T00:00:00Z'
const file = { id: 'file/1?x#y', name: 'Budget.pdf', mimeType: 'application/pdf', sizeBytes: '1000' }
const otherFile = { ...file, id: 'other', name: 'Forecast.pdf' }
const share = (id, file) => ({ id, file, url: null, expiresAt: null, createdAt })
const invite = {
  id: 'invite/1?x#y', email: 'viewer@example.test', role: 'viewer', status: 'pending',
  targetType: 'file', target: { name: file.name }, createdAt,
}
const linkDeletion = ['DELETE', '/files/file%2F1%3Fx%23y/share']
const inviteDeletion = ['DELETE', '/invites/invite%2F1%3Fx%23y']
const sentPath = '/invites?direction=sent'
const receivedPath = '/invites?direction=received'
const listingCalls = [['GET', '/files/shared-links'], ['GET', sentPath], ['GET', receivedPath]]
let dom, vite, act, h, createRoot, MemoryRouter, Routes, Route, SharedPage, root, container
let handleRequest

let blockedFetch

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  blockedFetch = spyOn(globalThis, 'fetch').mockImplementation(() => assert.fail('Network calls are not allowed'))
  dom = new JSDOM('<!doctype html><body></body>', {
    url: 'https://9drive.test/shared', pretendToBeVisual: true,
  })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, localStorage: dom.window.localStorage,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ createElement: h, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter, Routes, Route } = await import('react-router'))
  globalThis.sharedPageTestFetch = (...args) => handleRequest(...args)
  vite = await createServer({
    configFile: false, envFile: false,
    plugins: [{
      name: 'mock-shared-api', enforce: 'pre',
      resolveId(id) { if (id === `${src}/lib/api`) return '\0shared-api' },
      load(id) {
        if (id === '\0shared-api') return `
          export { formatBytes, formatDate } from '/src/lib/api.ts'
          export const apiFetch = (...args) => globalThis.sharedPageTestFetch(...args)
        `
      },
    }],
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ SharedPage } = await vite.ssrLoadModule('/src/pages/SharedPage.tsx'))
})

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
})
afterAll(async () => { await vite?.close(); dom?.window.close(); delete globalThis.sharedPageTestFetch; blockedFetch?.mockRestore() })

async function render(getResponse) {
  const calls = []
  handleRequest = async (path, { method = 'GET' } = {}) => {
    calls.push([method, path])
    return getResponse?.(method, path) ?? {
      '/files/shared-links': { shares: [] }, [sentPath]: { sent: [] }, [receivedPath]: { received: [] },
    }[path]
  }
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(h(MemoryRouter, { initialEntries: ['/shared'] },
    h('nav', null, 'Drive shell'),
    h(Routes, null,
      h(Route, { path: '/shared', element: h(SharedPage) }),
      h(Route, { path: '/all-files', element: h('h1', null, 'All files destination') }),
    ),
  )))
  return calls
}

const dialog = () => container.querySelector('dialog[open]')
const controls = name => [...container.querySelectorAll(`button[aria-label="${name}"]`)]
const linkControls = name => controls(`Turn off public links for ${name}`)
const inviteControls = () => controls(`Revoke invitation for ${file.name} sent to ${invite.email}`)

async function clickByText(scope, selector, label) {
  const control = [...scope.querySelectorAll(selector)].find(node => node.textContent.trim() === label)
  assert.ok(control && !control.disabled, `Expected an enabled ${label} control`)
  await act(async () => control.click())
}

test('Browse files navigates within the existing drive shell', async () => {
  const calls = await render()
  const shell = container.querySelector('nav')
  assert.match(container.textContent, /Nothing shared yet/)
  await clickByText(container, 'a[href="/all-files"]', 'Browse files')
  assert.equal(container.querySelector('h1')?.textContent, 'All files destination')
  assert.ok(container.querySelector('nav') === shell)
  assert.equal(window.location.pathname, '/shared', 'MemoryRouter navigation must not reload the document')
  assert.deepEqual(calls, listingCalls)
})

for (const [label, shares, received, sent, heading] of [
  ['public links', [share('link', file)], [invite], [], 'shared-public-links'],
  ['received invitations', [], [invite], [], 'shared-with-you'],
  ['sent invitations', [], [], [invite], 'shared-invited'],
]) {
  test(`sort control is in the first section heading for ${label}`, async () => {
    await render((method, path) => {
      if (path === '/files/shared-links') return { shares }
      if (path === sentPath || path === receivedPath) return { received, sent }
    })
    const sectionHeading = container.querySelector(`#${heading}`)?.closest('.folio-section')
    assert.ok(sectionHeading?.querySelector('[aria-label="Sort shared items"]'))
    assert.equal(container.querySelectorAll('[aria-label="Sort shared items"]').length, 1)
    assert.ok(container.querySelector('.folio-hero p') === null)
    assert.ok(sectionHeading?.querySelector('p') === null)
  })
}

test('confirmed public-link revocation deletes by escaped file ID and hides only its duplicate rows', async () => {
  const remaining = share('third-link', otherFile)
  const shares = [share('first-link', file), share('second-link', file), remaining]
  let refresh
  const pendingRefresh = new Promise(resolve => { refresh = resolve })
  let deleted = false
  const calls = await render((method, path) => {
    if (method === 'DELETE') { deleted = true; return {} }
    if (path === '/files/shared-links') return deleted ? pendingRefresh : { shares }
  })

  assert.equal(linkControls(file.name).length, 2)
  await act(async () => linkControls(file.name)[1].click())
  assert.match(dialog()?.textContent ?? '', /Turn off public links\?/)
  assert.deepEqual(calls, listingCalls)
  await clickByText(dialog(), 'button', 'Cancel')
  assert.ok(dialog() === null)
  assert.deepEqual(calls, listingCalls)

  await act(async () => linkControls(file.name)[0].click())
  await clickByText(dialog(), 'button', 'Turn off links')
  assert.ok(dialog() === null)
  assert.equal(linkControls(file.name).length, 0)
  assert.equal(linkControls(otherFile.name).length, 1)
  assert.deepEqual(calls, [...listingCalls, linkDeletion, listingCalls[0]])
  await act(async () => refresh({ shares: [remaining] }))
  assert.equal(linkControls(file.name).length, 0)
  assert.equal(linkControls(otherFile.name).length, 1)
})

test('failed invitation revocation preserves records and retries the escaped DELETE on confirmation', async () => {
  let attempts = 0
  const calls = await render((method, path) => {
    if (method === 'DELETE') {
      if (++attempts === 1) throw new Error('Could not revoke the invitation. Please try again.')
      return {}
    }
    if (path === sentPath) return { sent: attempts < 2 ? [invite] : [] }
    if (path === '/files/shared-links') return { shares: [share('first-link', file)] }
  })

  await act(async () => inviteControls()[0].click())
  assert.match(dialog()?.textContent ?? '', /Revoke invitation\?/)
  assert.deepEqual(calls, listingCalls)
  await clickByText(dialog(), 'button', 'Revoke invite')
  assert.match(dialog()?.textContent ?? '', /Could not revoke the invitation\. Please try again\./)
  assert.equal(inviteControls().length, 1)
  assert.equal(linkControls(file.name).length, 1)
  assert.deepEqual(calls, [...listingCalls, inviteDeletion])

  await clickByText(dialog(), 'button', 'Revoke invite')
  assert.ok(dialog() === null)
  assert.equal(inviteControls().length, 0)
  assert.equal(linkControls(file.name).length, 1)
  assert.deepEqual(calls, [...listingCalls, inviteDeletion, inviteDeletion, ...listingCalls.slice(1)])
})

test('sent and received invitation pages advance independently and recover from an empty last page', async () => {
  const firstReceived = { ...invite, id: 'first-received', target: { name: 'Received #1' } }
  const secondReceived = { ...invite, id: 'second-received', target: { name: 'Received #2' } }
  const sentNextPath = `${sentPath}&sentCursor=sent%2F1%3Fx%23`
  const receivedNextPath = `${receivedPath}&receivedCursor=received%2F1%3Fx%23`
  const calls = await render((_method, path) => {
    if (path === sentPath) return { sent: [invite], nextSentCursor: 'sent/1?x#' }
    if (path === receivedPath) return { received: [firstReceived], nextReceivedCursor: 'received/1?x#' }
    if (path === sentNextPath) return { sent: [], nextSentCursor: null }
    if (path === receivedNextPath) return { received: [secondReceived], nextReceivedCursor: null }
  })
  const pageNav = (direction) => container.querySelector(`nav[aria-label="${direction} invitation pages"]`)

  await clickByText(pageNav('sent'), 'button', 'Next page')
  assert.match(pageNav('sent').textContent, /Page 2/)
  assert.match(container.textContent, /No invitations on this page/)
  assert.match(container.textContent, /Received #1/)
  assert.equal(inviteControls().length, 0)
  assert.equal(document.activeElement?.id, 'shared-invited')

  await clickByText(pageNav('received'), 'button', 'Next page')
  assert.match(pageNav('received').textContent, /Page 2/)
  assert.match(container.textContent, /Received #2/)
  assert.doesNotMatch(container.textContent, /Received #1/)

  await clickByText(pageNav('sent'), 'button', 'Previous page')
  assert.match(pageNav('sent').textContent, /Page 1/)
  assert.equal(inviteControls().length, 1)
  assert.match(container.textContent, /Received #2/)
  assert.deepEqual(calls, [...listingCalls, ['GET', sentNextPath], ['GET', receivedNextPath], ['GET', sentPath]])
})
