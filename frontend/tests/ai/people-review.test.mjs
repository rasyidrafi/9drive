import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let vite
before(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: {
      '@': fileURLToPath(new URL('../../src', import.meta.url)),
      '@file-image-tasks': fileURLToPath(new URL('../../src/file-image-tasks.ts', import.meta.url)),
    } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
after(() => vite?.close())

const person = (id, name, provisional = false) => ({
  id, name, provisional, hidden: false, coverId: null, manualCover: false, photoCount: 2,
})
const main = person('one', 'Ada')
const alternative = person('two', 'Grace')
const face = { id: 'face', fileId: 'file', personId: null, confirmed: false, skipped: false, suggestion: main, alternative }

test('review shows two named options with separate confirmation and rejection, plus correction and dismissal', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const html = renderToStaticMarkup(createElement(FaceControls, { faces: [face], person: null, busy: false, run: async () => true }))
  for (const label of ['Confirm suggested person: Ada', 'Reject suggested person: Ada', 'Confirm alternative person: Grace', 'Reject alternative person: Grace']) {
    assert.ok(html.includes(`aria-label="${label}"`), label)
  }
  assert.match(html, /Choose another person/)
  assert.match(html, /Dismiss suggestion/)
})

function reviewDom(t) {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const original = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT, fetch: globalThis.fetch }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.getElementById('root'))
  t.after(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, original)
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else delete globalThis.localStorage
    window.close()
  })
  return { window, root }
}

test('confirming or rejecting the alternative sends its ID, not the primary suggestion', async (t) => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { window, root } = reviewDom(t)
  const actions = []
  const run = async (action) => { actions.push(action); return true }
  await act(async () => root.render(createElement(FaceControls, { faces: [face], person: null, busy: false, run })))
  for (const label of ['Confirm', 'Reject']) {
    await act(async () => window.document.querySelector(`button[aria-label="${label} alternative person: Grace"]`).click())
    await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  }
  assert.deepEqual(actions, [
    { type: 'confirm', ids: [face.id], personId: alternative.id }, { type: 'reject', ids: [face.id], personId: alternative.id },
  ])
})

test('named album review confirms either direction and saves using the status revision, not the face list revision', async (t) => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { window, root } = reviewDom(t)
  const questions = [{ first: main, second: alternative }]
  const actions = []
  let statusError = 0
  let status = {
    enabled: true, indexing: true, revision: 9, pending: 0, pendingIndex: 0, failed: 0, processed: 0,
    review: 1, lastSyncAt: null, workerAvailable: true, healthy: true, canUndo: false, undoConflict: null, history: [], mergeQuestions: questions,
  }
  globalThis.fetch = async (path, options) => {
    if (path.endsWith('/status')) return statusError ? Response.json({}, { status: statusError }) : Response.json(status)
    if (path.endsWith('/actions')) {
      const change = JSON.parse(options.body)
      actions.push(change)
      if (actions.length === 1) {
        status = { ...status, revision: 10 }
        return Response.json({ code: 'PEOPLE_STALE', message: 'Changed' }, { status: 409 })
      }
      const open = change.action.type === 'undo'
      status = { ...status, revision: status.revision + 1, mergeQuestions: open ? questions : [], review: Number(open), canUndo: !open }
      return Response.json({ revision: status.revision })
    }
    return Response.json({ items: [], total: 0, revision: 42, person: null })
  }
  const click = async (label) => {
    const button = [...window.document.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
    assert.ok(button, label)
    await act(async () => button.click())
  }
  await act(async () => root.render(createElement(PeoplePage)))
  await click('Review (1)')
  assert.doesNotMatch(window.document.body.textContent, /Nothing to review/)
  await click('Merge into Ada')
  assert.match(window.document.querySelector('dialog').textContent, /keep the name “Ada”/)
  assert.equal(actions.length, 0)
  await click('Merge albums')
  assert.match(window.document.body.textContent, /review and try again/)
  assert.ok(window.document.querySelector('dialog') === null)
  await click('Merge into Grace')
  assert.match(window.document.querySelector('dialog').textContent, /keep the name “Grace”/)
  await click('Cancel')
  await click('Keep separate')
  assert.match(window.document.body.textContent, /Nothing to review/)
  await click('Undo latest change')
  await click('Merge into Grace')
  await click('Merge albums')
  assert.deepEqual(actions, [
    { revision: 9, action: { type: 'merge', personId: 'one', sourceId: 'two' } },
    { revision: 10, action: { type: 'separate', personId: 'one', sourceId: 'two' } },
    { revision: 11, action: { type: 'undo' } },
    { revision: 12, action: { type: 'merge', personId: 'two', sourceId: 'one' } },
  ])
  await click('Undo latest change')
  const refresh = () => act(async () => window.document.querySelector('button[aria-label="Refresh people"]').click())
  statusError = 503
  await refresh()
  assert.equal(window.document.querySelector('button[aria-label="Keep separate: Ada and Grace"]').disabled, true)
  statusError = 403
  await refresh()
  assert.ok(window.document.querySelector('button[aria-label="Keep separate: Ada and Grace"]') === null)
})

test('provisional albums appear separately with counts of distinct source files', async () => {
  const { PeopleSection } = await vite.ssrLoadModule('/src/modules/ai/people/people-view-parts.tsx')
  const data = { nav: { hidden: false }, people: { people: [person('pair', 'Provisional', true), main], total: 2 }, layout: {} }
  const html = renderToStaticMarkup(createElement(PeopleSection, { data, interactions: { openPerson() {} }, busy: false }))
  assert.match(html, /aria-label="Established people".*View Ada: 2 files.*Candidate pairs.*View Provisional: 2 files/)
})

test('waiting, dismissed and ambiguous faces have different labels', async () => {
  const { faceStateText } = await vite.ssrLoadModule('/src/modules/ai/people/people-format.ts')
  assert.equal(faceStateText(face), 'Two possible matches')
  assert.equal(faceStateText({ ...face, skipped: true }), 'Dismissed from review')
  assert.equal(faceStateText({ ...face, suggestion: null, alternative: null }), 'Waiting for evidence')
})

test('worker, indexing and processing errors are separate, and history explains blocked undo', async () => {
  const { PeopleHistory, PeopleStatusBanners } = await vite.ssrLoadModule('/src/modules/ai/people/people-status-ui.tsx')
  const status = {
    enabled: true, indexing: true, pending: 0, pendingIndex: 3, failed: 1, healthy: true, workerAvailable: false,
    canUndo: false, undoConflict: 'An album was changed after the merge.', history: [
      { kind: 'auto-merge', createdAt: '2026-06-02T00:00:00Z' }, { kind: 'rename', createdAt: '2026-06-01T00:00:00Z' },
    ],
  }
  const banners = renderToStaticMarkup(createElement(PeopleStatusBanners, { state: { status }, allowed: true, busy: false }))
  assert.match(banners, /No compatible face analysis worker/)
  assert.match(banners, /Waiting for biometric indexing: 3 faces/)
  assert.match(banners, /People processing failed for 1 item/)
  const history = renderToStaticMarkup(createElement(PeopleHistory, { status }))
  assert.match(history, /An album was changed after the merge/)
  assert.match(history, /Automatically combined duplicate albums.*Changed a name/)
})

test('face tabs reuse results only for the current revision and clear on refresh', async t => {
  const { root } = reviewDom(t)
  const { useFaceList } = await vite.ssrLoadModule('/src/modules/ai/people/people-list-hooks.ts')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const calls = []
  let revision = 1
  t.mock.method(peopleApi, 'listFaces', async ({ view }) => {
    calls.push(view)
    return { items: [face], total: 1, revision, person: null }
  })
  const noop = () => {}
  const options = { allowed: true, offset: 0, personId: null, revisionRef: { current: null }, setOffset: noop, setNotice: noop, setDetailPerson: noop }
  let state
  function Panel({ view }) {
    state = useFaceList({ ...options, faceView: view })
    return null
  }
  const show = view => act(async () => root.render(createElement(Panel, { view })))
  await show('review')
  await show('unassigned')
  await show('review')
  assert.deepEqual(calls, ['review', 'unassigned'])
  revision++
  await act(async () => state.refresh())
  await show('unassigned')
  assert.deepEqual(calls, ['review', 'unassigned', 'review', 'unassigned'])
})
