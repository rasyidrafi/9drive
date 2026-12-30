import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { MemoryRouter } from 'react-router'
import { createServer } from 'vite'

let vite, createRoot
beforeAll(async () => {
  const { window } = new JSDOM()
  const old = { window: globalThis.window, document: globalThis.document }
  Object.assign(globalThis, { window, document: window.document })
  ;({ createRoot } = await import('react-dom/client'))
  Object.assign(globalThis, old)
  window.close()
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: {
    '@': fileURLToPath(new URL('../../src', import.meta.url)),
    '@file-image-tasks': fileURLToPath(new URL('../../src/modules/ai/file-image-task-composition.ts', import.meta.url)),
  } }, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
})
afterAll(() => vite?.close())
afterEach(() => mock.restore())

const person = { id: 'one', name: 'Ada', kind: 'cluster', identityId: null, profileIds: [], clusterIds: ['one'], provisional: false, hidden: false, coverId: null, manualCover: false, photoCount: 1 }

async function setup(status, prepare) {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const old = { window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch, ResizeObserver: globalThis.ResizeObserver, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} } })
  let access = { enabled: true, indexing: true }
  let reads = 0
  globalThis.fetch = async path => {
    if (String(path).endsWith('/system/ai/people/access')) { reads++; return Response.json(await access) }
    if (String(path).endsWith('/frame-action')) return Response.json({ revision: 42 })
    return new Response('', { status: 404 })
  }
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  spyOn(peopleApi, 'getStatus').mockImplementation(status)
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listPeople').mockResolvedValue({ items: [person], total: 1, revision: 41 })
  spyOn(peopleApi, 'listFaces').mockResolvedValue({ items: [], total: 0, revision: 42, person, files: [] })
  const writes = []
  spyOn(peopleApi, 'postAction').mockImplementation(async value => { writes.push(value); return { revision: value.revision + 1 } })
  const { default: Page } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  await prepare?.({ peopleApi, window })
  const root = createRoot(window.document.getElementById('root'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, old)
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else delete globalThis.localStorage
    window.close()
  })
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(Page))))
  const click = async selector => {
    const element = window.document.querySelector(selector)
    assert.ok(element, selector)
    await act(async () => element.click())
  }
  return { window, click, writes, setAccess: value => { access = value }, accessReads: () => reads }
}

test('cards and revision-safe edits work while health is blocked; withdrawal removes protected data', async () => {
  const ui = await setup(() => new Promise(() => {}))
  assert.ok(ui.window.document.querySelector('[data-person-card="cluster:one"]'))
  assert.equal(ui.accessReads(), 1)
  await ui.click('[data-person-card="cluster:one"]')
  await ui.click('button[aria-label="Person actions"]')
  const hide = [...ui.window.document.querySelectorAll('button')].find(item => item.textContent.includes('Hide person'))
  assert.ok(hide)
  await act(async () => hide.click())
  const confirm = [...ui.window.document.querySelectorAll('dialog button')].find(item => item.textContent.trim() === 'Hide person')
  assert.ok(confirm)
  await act(async () => confirm.click())
  assert.equal(ui.writes[0].revision, 42)
  ui.setAccess({ enabled: false, indexing: true })
  await ui.click('button[aria-label="Refresh people"]')
  assert.ok(ui.window.document.querySelector('[data-person-card]') === null)
  assert.match(ui.window.document.body.textContent, /People grouping is off/)
})

test('health failure does not suppress published cards', async () => {
  const ui = await setup(async () => { throw new Error('health unavailable') })
  assert.ok(ui.window.document.querySelector('[data-person-card="cluster:one"]'))
  assert.match(ui.window.document.body.textContent, /Couldn’t load People status/)
})


test('a late disabled health result withdraws previously displayed cards', async () => {
  let resolveStatus
  const ui = await setup(() => new Promise(resolve => { resolveStatus = resolve }))
  assert.ok(ui.window.document.querySelector('[data-person-card="cluster:one"]'))
  await act(async () => resolveStatus({ enabled: false, indexing: true }))
  assert.ok(ui.window.document.querySelector('[data-person-card]') === null)
  assert.match(ui.window.document.body.textContent, /People grouping is off/)
})

test('refresh hides old cards until fresh access is confirmed', async () => {
  const ui = await setup(() => new Promise(() => {}))
  let resolveAccess
  ui.setAccess(new Promise(resolve => { resolveAccess = resolve }))
  await ui.click('button[aria-label="Refresh people"]')
  assert.ok(ui.window.document.querySelector('[data-person-card]') === null)
  await act(async () => resolveAccess({ enabled: false, indexing: true }))
  assert.ok(ui.window.document.querySelector('[data-person-card]') === null)
  assert.match(ui.window.document.body.textContent, /People grouping is off/)
})

test('frame edit refreshes lists without remounting unrelated mounted covers', async () => {
  const cache = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const pending = Promise.withResolvers()
  let reads = 0
  const cards = [
    { ...person, coverId: 'track' },
    { ...person, id: 'two', name: 'Grace', clusterIds: ['two'], coverId: 'other' },
  ]
  const urls = new Map()
  let serial = 0
  spyOn(cache, 'acquirePeopleThumbnail').mockImplementation(path => {
    if (!urls.has(path)) urls.set(path, `blob:scoped-${++serial}`)
    const url = urls.get(path)
    return { url, ready: Promise.resolve(url), invalidated: new Promise(() => {}), release() {}, promote() {} }
  })
  spyOn(cache, 'invalidatePeopleThumbnail').mockImplementation(id => {
    for (const path of urls.keys()) if (path.includes(`/faces/${id}/thumbnail`)) urls.delete(path)
  })
  const ui = await setup(() => new Promise(() => {}), ({ peopleApi }) => {
    peopleApi.listPeople.mockImplementation(async () => ++reads === 1 ? { items: cards, total: 2, revision: 41 } : pending.promise)
  })
  const cover = id => ui.window.document.querySelector(`[data-person-card="cluster:${id}"] img`)
  const before = cover('two')
  assert.ok(before)
  const source = before.src
  const { saveFrameEdit } = await vite.ssrLoadModule('/src/modules/ai/file-frame-actions.tsx')
  await act(async () => saveFrameEdit({ id: 'track', frameIndex: 1, revision: 41 }, { type: 'ignore' }))
  assert.equal(reads, 2, 'the page revalidates its listing')
  assert.ok(cover('two') === before, 'the unrelated cover stays mounted while refresh is pending')
  assert.equal(cover('two').src, source)
  await act(async () => pending.resolve({ items: cards, total: 2, revision: 42 }))
  assert.ok(cover('two') === before, 'the unrelated cover remains mounted after refreshed data arrives')
  assert.equal(cover('two').src, source)
})

test('a broad access withdrawal removes retained cards during a scoped refresh', async () => {
  const pending = Promise.withResolvers()
  let reads = 0
  const ui = await setup(() => new Promise(() => {}), ({ peopleApi }) => {
    peopleApi.listPeople.mockImplementation(async () => ++reads === 1 ? { items: [person], total: 1, revision: 41 } : pending.promise)
  })
  const session = await vite.ssrLoadModule('/src/lib/thumbnail-session.ts')
  await act(async () => session.discardPeopleThumbnails(['face']))
  assert.ok(ui.window.document.querySelector('[data-person-card="cluster:one"]'))
  ui.setAccess({ enabled: false, indexing: true })
  await act(async () => ui.window.dispatchEvent(new ui.window.CustomEvent(session.peopleInvalidatedEvent, { detail: { remote: true } })))
  assert.ok(ui.window.document.querySelector('[data-person-card]') === null)
  assert.match(ui.window.document.body.textContent, /People grouping is off/)
})

test('cross-tab invalidation seals face IDs, invalidates only matching IDs and rejects other sessions', async () => {
  const { window } = new JSDOM('', { url: 'https://example.test/' })
  const old = { window: globalThis.window, document: globalThis.document, BroadcastChannel: globalThis.BroadcastChannel }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  window.localStorage.setItem('9drive.sessionId', 'session-a')
  window.localStorage.setItem('9drive.user', JSON.stringify({ id: 'user-a', role: 'user' }))
  let channel
  class Channel {
    constructor() { channel = this; this.messages = [] }
    postMessage(message) { this.messages.push(message) }
    close() {}
  }
  Object.assign(globalThis, { window, document: window.document, BroadcastChannel: Channel })
  const cache = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const invalidated = []
  spyOn(cache, 'invalidatePeopleThumbnail').mockImplementation(id => invalidated.push(id))
  const session = await vite.ssrLoadModule('/src/lib/thumbnail-session.ts')
  const events = []
  window.addEventListener(session.peopleInvalidatedEvent, event => events.push(event.detail))
  const stop = session.watchThumbnailSession()
  onTestFinished(() => {
    stop()
    Object.assign(globalThis, old)
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else delete globalThis.localStorage
    window.close()
  })
  session.discardPeopleThumbnails(['private-face'])
  for (let count = 0; count < 50 && channel.messages.length === 0; count++) await new Promise(resolve => setTimeout(resolve, 2))
  assert.equal(channel.messages.length, 1)
  const message = channel.messages[0]
  assert.doesNotMatch(JSON.stringify(message), /private-face|session-a/)
  channel.onmessage({ data: message })
  for (let count = 0; count < 50 && events.length < 2; count++) await new Promise(resolve => setTimeout(resolve, 2))
  assert.deepEqual(events, [{ ids: ['private-face'], remote: false }, { ids: ['private-face'], remote: true }])
  assert.deepEqual(invalidated, ['private-face', 'private-face'])
  window.localStorage.setItem('9drive.sessionId', 'session-b')
  channel.onmessage({ data: message })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(events.length, 2)
  assert.deepEqual(invalidated, ['private-face', 'private-face'])
})
