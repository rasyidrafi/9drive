import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter, useLocation } from 'react-router'
import { createServer } from 'vite'

let vite, createRoot, peopleAccess
beforeAll(async () => {
  const { window } = new JSDOM()
  const previous = { window: globalThis.window, document: globalThis.document }
  Object.assign(globalThis, { window, document: window.document })
  try {
    ;({ createRoot } = await import('react-dom/client'))
  } finally {
    Object.assign(globalThis, previous)
    window.close()
  }

  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: [
      { find: '@', replacement: fileURLToPath(new URL('../../src', import.meta.url)) },
      { find: '@file-image-tasks', replacement: fileURLToPath(new URL('../../src/modules/ai/file-image-task-composition.ts', import.meta.url)) },
      { find: /^@videojs\/react\/video$/, replacement: fileURLToPath(new URL('../fixtures/videojs.mock.tsx', import.meta.url)) },
    ] },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  peopleAccess = await vite.ssrLoadModule('/src/modules/ai/people/access.ts')
})
beforeEach(() => spyOn(peopleAccess, 'getPeopleAccess').mockResolvedValue({ enabled: true, indexing: true }))
afterAll(() => vite?.close())

const person = (id, name, provisional = false) => ({
  id, name, kind: 'cluster', identityId: null, profileIds: ['model-a'], clusterIds: [id],
  provisional, hidden: false, coverId: null, manualCover: false, photoCount: 2,
})
const main = person('one', 'Ada')
const alternative = person('two', 'Grace')
const face = { id: 'face', fileId: 'file', profileId: 'model-a', personId: null, confirmed: false, skipped: false, suggestion: main, alternative }

test('review shows two named options with separate confirmation and rejection, plus correction and dismissal', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const html = renderToStaticMarkup(createElement(FaceControls, { context: 'review', faces: [face], person: null, busy: false, run: async () => true }))
  for (const label of ['Confirm suggested person: Ada', 'Reject suggested person: Ada', 'Confirm alternative person: Grace', 'Reject alternative person: Grace']) {
    assert.ok(html.includes(`aria-label="${label}"`), label)
  }
  assert.match(html, /Choose another person/)
  assert.match(html, /Dismiss suggestion/)
  assert.match(html, /Ignore faces/)
})

function reviewDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const original = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT, fetch: globalThis.fetch, ResizeObserver: globalThis.ResizeObserver }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true, ResizeObserver: class { observe() {} disconnect() {} } })
  const root = createRoot(window.document.getElementById('root'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, original)
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage)
    else delete globalThis.localStorage
    window.close()
  })
  return { window, root }
}

async function fakePeopleCrops() {
  const cache = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const active = new Set()
  let generation = 0
  let requests = 0
  const urls = new Map()
  spyOn(cache, 'acquirePeopleThumbnail').mockImplementation(path => {
    let url = urls.get(path)
    if (!url) { url = `blob:fixture-${generation}-${++requests}`; urls.set(path, url) }
    const deferred = Promise.withResolvers()
    const lease = { path, deferred }
    active.add(lease)
    return { url, ready: Promise.resolve(url), invalidated: deferred.promise,
      release() { active.delete(lease) }, promote() {} }
  })
  spyOn(cache, 'clearPeopleThumbnails').mockImplementation(() => {
    generation++
    urls.clear()
    for (const lease of active) lease.deferred.resolve()
    active.clear()
  })
  const invalidations = []
  spyOn(cache, 'invalidatePeopleThumbnail').mockImplementation(id => {
    invalidations.push(id)
    const base = `/faces/${encodeURIComponent(id)}/thumbnail`
    for (const path of urls.keys()) if (path.includes(base)) urls.delete(path)
    for (const lease of active) if (lease.path.includes(base)) { lease.deferred.resolve(); active.delete(lease) }
  })
  return { requests: () => requests, invalidations, clear: () => cache.clearPeopleThumbnails() }
}

async function fakeFileCovers() {
  const cache = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  spyOn(cache, 'acquireThumbnail').mockImplementation(() => {
    const url = 'blob:fixture-file-cover'
    return { url, ready: Promise.resolve(url), invalidated: new Promise(() => {}), release() {}, promote() {} }
  })
}

test('frame edits reload only that face’s crops while unrelated mounted faces stay intact', async () => {
  const { default: Thumbnail } = await vite.ssrLoadModule('/src/modules/ai/people/thumbnail.tsx')
  const { saveFrameEdit } = await vite.ssrLoadModule('/src/modules/ai/file-frame-actions.tsx')
  const crops = await fakePeopleCrops()
  const { window, root } = reviewDom()
  window.HTMLImageElement.prototype.decode = async () => {}
  let fail = true
  globalThis.fetch = async url => String(url).endsWith('/frame-action') ?
    (fail ? Response.json({ code: 'PEOPLE_STALE', message: 'Changed' }, { status: 409 }) : Response.json({ revision: 2 })) :
    new Response(new Blob(['crop'], { type: 'image/webp' }))
  const sources = () => [...window.document.querySelectorAll('.private-thumbnail[data-ready="true"] img')]
  const tiles = [undefined, 0, 1].map((frameIndex, key) => createElement(Thumbnail, { id: 'track', key, frameIndex, alt: '' }))
  tiles.push(createElement(Thumbnail, { id: 'other', key: 'other', alt: '' }))
  await act(async () => root.render(tiles))
  const before = sources()
  assert.equal(before.length, 4)
  const previousUrls = before.map(image => image.src)
  const unrelated = before[3]
  const edit = () => saveFrameEdit({ id: 'track', frameIndex: 1, revision: 1 }, { type: 'move', personId: main.id })
  await act(async () => assert.rejects(edit()))
  assert.deepEqual(crops.invalidations, [])
  assert.ok(sources()[3] === unrelated)
  fail = false
  await act(async () => edit())
  const after = sources()
  assert.equal(after.length, 4)
  assert.deepEqual(crops.invalidations, ['track'])
  assert.ok(after.slice(0, 3).every(image => !previousUrls.includes(image.src)))
  assert.ok(after[3] === unrelated, 'unrelated face remains mounted')
  assert.equal(after[3].src, previousUrls[3])
  assert.equal(crops.requests(), 7, 'only the three affected crops are reacquired')
  await act(async () => crops.clear())
  assert.equal(sources().length, 0, 'broad access withdrawal still invalidates all mounted crops')
})

test('frame assignment and split pin the current cluster and disable moving back to it', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { AssignFaceDialog } = await vite.ssrLoadModule('/src/modules/ai/file-frame-actions.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  const source = person('unnamed', null)
  const list = spyOn(peopleApi, 'listPeople').mockResolvedValue({ items: [alternative, main], total: 2, revision: 1 })
  const submit = () => window.document.querySelector('dialog button[type="submit"]')
  async function verify(label) {
    await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 10)) })
    const radios = window.document.querySelectorAll('dialog input[type="radio"]')
    assert.equal(radios[1].checked, true)
    const [first, second] = [...radios].slice(4)
    assert.equal(radios.length, 6)
    assert.equal(first.closest('label').textContent.includes(label), true)
    assert.equal(first.checked, true)
    assert.equal(submit().disabled, true)
    await act(async () => second.click())
    assert.equal(submit().disabled, false)
    assert.doesNotMatch(window.document.querySelector('dialog').textContent, /The selected faces will be confirmed|Other faces in the same photos/)
    await act(async () => first.click())
    assert.equal(submit().disabled, true)
  }
  await act(async () => root.render(createElement(AssignFaceDialog, { target: { ...face, personId: main.id, name: main.name, frameIndex: 1 }, onClose() {}, onDone() {} })))
  await verify('Ada')
  list.mockResolvedValue({ items: [alternative], total: 3, revision: 1 })
  await act(async () => root.render(createElement(FaceControls, { context: 'person', compact: true, person: source, faces: [{ ...face, personId: source.id }], busy: false, run: async () => true })))
  const actions = window.document.querySelector('[role="group"][aria-label="Selected face actions"]')
  assert.deepEqual([...actions.querySelectorAll(':scope > button')].map(button => button.textContent.trim()),
    ['Confirm faces', 'Reject faces', 'Split / move', 'Use as cover', 'Ignore faces'])
  await act(async () => [...window.document.querySelectorAll('button')].find(button => button.textContent === 'Split / move').click())
  await verify('Unnamed person')
})

test('file-frame Unassign submits unassign and Ignore opens the existing confirmation first', async () => {
  const { AssignFaceDialog } = await vite.ssrLoadModule('/src/modules/ai/file-frame-actions.tsx')
  const { window, root } = reviewDom()
  const requests = []
  globalThis.fetch = async (path, options) => {
    requests.push({ path: String(path), body: JSON.parse(options.body) })
    return Response.json({ revision: 2 })
  }
  let done = 0
  const target = { ...face, personId: main.id, name: main.name, frameIndex: 3, revision: 1 }
  await act(async () => root.render(createElement(AssignFaceDialog, { target, onClose() {}, onDone() { done++ } })))
  const unassign = [...window.document.querySelectorAll('dialog input[type="radio"]')]
    .find(input => input.closest('label').textContent.trim() === 'Unassign')
  assert.ok(unassign)
  await act(async () => unassign.click())
  await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  assert.deepEqual(requests, [{
    path: 'http://localhost:4000/system/ai/people/faces/face/frame-action',
    body: { revision: 1, frameIndex: 3, action: { type: 'unassign' } },
  }])
  assert.equal(done, 1)

  requests.length = 0
  done = 0
  await act(async () => root.render(createElement(AssignFaceDialog, { target, onClose() {}, onDone() { done++ } })))
  const ignore = [...window.document.querySelectorAll('dialog input[type="radio"]')]
    .find(input => input.closest('label').textContent.trim() === 'Ignore')
  assert.ok(ignore)
  await act(async () => ignore.click())
  assert.equal(requests.length, 0)
  await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  assert.equal(window.document.querySelectorAll('dialog').length, 1)
  assert.match(window.document.querySelector('dialog').textContent, /Only this face in the selected frame will be ignored/)
  assert.equal(requests.length, 0)
  await act(async () => [...window.document.querySelectorAll('dialog button')].find(button => button.textContent === 'Ignore face').click())
  assert.deepEqual(requests, [{
    path: 'http://localhost:4000/system/ai/people/faces/face/frame-action',
    body: { revision: 1, frameIndex: 3, action: { type: 'ignore' } },
  }])
  assert.equal(done, 1)
})

test('Review Move and Create dialogs share the destination row and keep the suggested person excluded from Move', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  const list = spyOn(peopleApi, 'listPeople').mockResolvedValue({ items: [main, alternative], total: 2, revision: 1 })
  await act(async () => root.render(createElement(FaceControls, { context: 'review', faces: [face], person: null, busy: false, run: async () => true })))
  await act(async () => [...window.document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Choose another person').click())
  await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 10)) })
  assert.deepEqual([...window.document.querySelectorAll('dialog form > fieldset > fieldset label')].map(label => label.textContent.trim()), ['Existing', 'New person', 'Ignore'])
  const existing = window.document.querySelector('dialog input[type="radio"][aria-label="Existing person"]')
  assert.ok(existing?.checked)
  assert.ok(existing.closest('label').querySelector('svg[aria-hidden="true"]'))
  assert.match(window.document.querySelector('dialog').textContent, /Grace/)
  assert.doesNotMatch(window.document.querySelector('dialog').textContent, /Ada/)
  await act(async () => [...window.document.querySelectorAll('dialog button')].find(button => button.textContent.trim() === 'Cancel').click())
  await act(async () => [...window.document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Create person').click())
  const destinationLabels = [...window.document.querySelectorAll('dialog form > fieldset > fieldset label')]
  assert.deepEqual(destinationLabels.map(label => label.textContent.trim()), ['Existing', 'New person', 'Ignore'])
  assert.equal(window.document.querySelector('dialog input[type="radio"]').checked, false)
  assert.equal([...window.document.querySelectorAll('dialog input[type="radio"]')][1].checked, true)
  assert.ok(window.document.querySelector('dialog input[type="search"]') === null)
})

test('unassigned uses the compact selection bar with the eligible destination row', async () => {
  const { FaceSelectionBar } = await vite.ssrLoadModule('/src/modules/ai/people/people-face-parts.tsx')
  const { window, root } = reviewDom()
  const data = { nav: { frameMode: false }, derived: { chosenFaces: [face] }, faces: { faces: [face] }, selection: { selectedIds: new Set([face.id]) } }
  await act(async () => root.render(createElement(FaceSelectionBar, { data, person: null, busy: false, controlsBusy: false, run: async () => true })))
  const buttons = [...window.document.querySelectorAll('.folio-selection button')]
  assert.deepEqual(buttons.map(button => button.textContent.trim()), ['Move / create faces', 'Ignore faces', 'Clear'])
  await act(async () => buttons[0].click())
  assert.deepEqual([...window.document.querySelectorAll('dialog form > fieldset > fieldset label')].map(label => label.textContent.trim()), ['Existing', 'New person', 'Ignore'])
})

test('confirming or rejecting the alternative sends its ID, not the primary suggestion', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { window, root } = reviewDom()
  const actions = []
  const run = async (action) => { actions.push(action); return true }
  await act(async () => root.render(createElement(FaceControls, { context: 'review', faces: [face], person: null, busy: false, run })))
  for (const label of ['Confirm', 'Reject']) {
    await act(async () => window.document.querySelector(`button[aria-label="${label} alternative person: Grace"]`).click())
    await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  }
  assert.deepEqual(actions, [
    { type: 'confirm', ids: [face.id], personId: alternative.id }, { type: 'reject', ids: [face.id], personId: alternative.id },
  ])
})

test('named album review confirms either direction and saves using the status revision, not the face list revision', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { window, root } = reviewDom()
  const questions = [{ first: main, second: alternative }]
  const actions = []
  let statusError = 0
  let status = {
    enabled: true, indexing: true, revision: 9, pending: 0, pendingIndex: 0, failed: 0, processed: 0,
    review: 1, lastSyncAt: null, workerAvailable: true, healthy: true, canUndo: false, undoConflict: 'Blocked', history: [{ kind: 'rename', createdAt: '2026-06-01T00:00:00Z' }], mergeQuestions: questions,
  }
  globalThis.fetch = async (path, options) => {
    if (path.endsWith('/profiles')) return Response.json({ profiles: [] })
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
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(PeoplePage))))
  assert.doesNotMatch(window.document.body.textContent, /People history|Can’t undo the latest change/)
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
  assert.doesNotMatch(window.document.body.textContent, /Undo latest change|People history/)
  status = { ...status, mergeQuestions: questions, review: 1 }
  const refresh = () => act(async () => window.document.querySelector('button[aria-label="Refresh people"]').click())
  await refresh()
  await click('Merge into Grace')
  await click('Merge albums')
  assert.deepEqual(actions, [
    { revision: 9, action: { type: 'merge', personId: 'one', sourceId: 'two' } },
    { revision: 10, action: { type: 'separate', personId: 'one', sourceId: 'two' } },
    { revision: 11, action: { type: 'merge', personId: 'two', sourceId: 'one' } },
  ])
  status = { ...status, mergeQuestions: questions, review: 1 }
  await refresh()
  statusError = 503
  await refresh()
  assert.ok(window.document.querySelector('button[aria-label="Keep separate: Ada and Grace"]') === null)
  assert.match(window.document.body.textContent, /Couldn’t refresh People status/)
  statusError = 403
  await click('Try again')
  assert.ok(window.document.querySelector('button[aria-label="Keep separate: Ada and Grace"]') === null)
})

test('provisional albums appear separately with counts of distinct source files', async () => {
  const { PeopleSection } = await vite.ssrLoadModule('/src/modules/ai/people/people-view-parts.tsx')
  const data = { nav: { hidden: false }, people: { people: [person('pair', 'Provisional', true), main], total: 2, offset: 0, setOffset() {} }, layout: {} }
  const html = renderToStaticMarkup(createElement(PeopleSection, { data, interactions: { openPerson() {} }, busy: false }))
  assert.match(html, /aria-label="Established people".*View Ada: 2 files.*Candidate pairs.*View Provisional: 2 files/)
})

test('waiting, dismissed and ambiguous faces have different labels', async () => {
  const { faceStateText } = await vite.ssrLoadModule('/src/modules/ai/people/people-format.ts')
  assert.equal(faceStateText(face), 'Two possible matches')
  assert.equal(faceStateText({ ...face, skipped: true }), 'Dismissed from review')
  assert.equal(faceStateText({ ...face, suggestion: null, alternative: null }), 'Waiting for evidence')
})

test('pending biometric indexing is silent while worker and processing errors remain visible', async () => {
  const { PeoplePendingStatus, PeopleStatusBanners } = await vite.ssrLoadModule('/src/modules/ai/people/people-status-ui.tsx')
  const status = {
    enabled: true, indexing: true, pending: 0, pendingIndex: 3, failed: 1, healthy: true, workerAvailable: false,
    canUndo: false, undoConflict: 'An album was changed after the merge.', history: [
      { kind: 'auto-merge', createdAt: '2026-06-02T00:00:00Z' }, { kind: 'rename', createdAt: '2026-06-01T00:00:00Z' },
    ],
  }
  const banners = renderToStaticMarkup(createElement(PeopleStatusBanners, { state: { status }, allowed: true, busy: false }))
  assert.match(banners, /No compatible face analysis worker/)
  assert.doesNotMatch(banners, /Waiting for biometric indexing/)
  assert.match(banners, /People processing failed for 1 item/)
  const pendingOnly = { ...status, pendingIndex: 1, failed: 0, workerAvailable: true }
  assert.equal(renderToStaticMarkup(createElement(PeopleStatusBanners, { state: { status: pendingOnly }, allowed: true, busy: false })), '')
  const grouping = renderToStaticMarkup(createElement(PeoplePendingStatus, { status: { ...pendingOnly, pending: 1, lastSyncAt: null }, allowed: true }))
  assert.match(grouping, /Grouping faces… 1 face pending/)
})

test('switching face tabs or model scope fetches fresh rows and never reuses another scope', async () => {
  const { root } = reviewDom()
  const { useFaceList } = await vite.ssrLoadModule('/src/modules/ai/people/people-list-hooks.ts')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const calls = []
  const paging = []
  let revision = 1
  spyOn(peopleApi, 'listFaces').mockImplementation(async ({ view, profileId, offset, revision: previous }) => {
    calls.push(`${view}:${profileId}`)
    paging.push({ offset, previous })
    return { items: [face], total: 80, revision, person: null }
  })
  const noop = () => {}
  const options = { allowed: true, personId: null, onWithdrawal: noop }
  let state
  function Panel({ view, profileId }) {
    state = useFaceList({ ...options, faceView: view, profileId })
    return null
  }
  const show = (view, profileId) => act(async () => root.render(createElement(Panel, { view, profileId })))
  await show('review', 'model-a')
  await show('unassigned', 'model-a')
  await show('review', 'model-a')
  assert.deepEqual(calls, ['review:model-a', 'unassigned:model-a', 'review:model-a'])
  revision++
  await act(async () => state.refresh())
  await act(async () => state.setOffset(40))
  assert.deepEqual(paging.at(-1), { offset: 40, previous: undefined })
  await show('review', 'model-s')
  assert.deepEqual(calls.slice(-2), ['review:model-a', 'review:model-s'])
  assert.deepEqual(paging.at(-1), { offset: 0, previous: undefined })
})

test('album tabs keep separate pages without refetching until refresh or a scope change', async () => {
  const { root } = reviewDom()
  const { useFaceList } = await vite.ssrLoadModule('/src/modules/ai/people/people-list-hooks.ts')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const calls = []
  spyOn(peopleApi, 'listFaces').mockImplementation(async options => {
    calls.push({ frames: options.frames, offset: options.offset, personId: options.personId })
    return { items: [], files: [], total: 80, frameTotal: 95, revision: 7, person: main }
  })
  let state
  const onWithdrawal = () => {}
  function Panel({ frames, personId }) {
    state = useFaceList({ allowed: true, faceView: 'person', personId, frames, onWithdrawal })
    return null
  }
  const show = (frames, personId = 'one') => act(async () => root.render(createElement(Panel, { frames, personId })))
  await show(false)
  await act(async () => state.setOffset(40))
  await show(true)
  assert.deepEqual(calls.map(({ frames, offset }) => ({ frames, offset })), [
    { frames: false, offset: 0 }, { frames: false, offset: 40 }, { frames: true, offset: 0 },
  ])
  assert.equal(state.data.frameTotal, 95)
  await show(false)
  assert.equal(state.offset, 40)
  await show(true)
  assert.equal(state.offset, 0)
  assert.equal(calls.length, 3)

  await act(async () => state.refresh())
  assert.deepEqual(calls.slice(3), [
    { frames: false, offset: 40, personId: 'one' }, { frames: true, offset: 0, personId: 'one' },
  ])
  await show(false, 'two')
  assert.deepEqual(calls.slice(5), [{ frames: false, offset: 0, personId: 'two' }])
})

test('saving a viewer thumbnail updates cached People media without a reload, even if its previous settings differ', async () => {
  await fakeFileCovers()
  const { root, window } = reviewDom()
  window.HTMLImageElement.prototype.decode = async () => {}
  const { useFaceList } = await vite.ssrLoadModule('/src/modules/ai/people/people-list-hooks.ts')
  const { FileCover } = await vite.ssrLoadModule('/src/components/drive/FileCover.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { saveThumbnailSettings } = await vite.ssrLoadModule('/src/lib/thumbnail-settings.ts')
  const cached = { id: 'media-thumb', name: 'Media.webp', mimeType: 'image/webp', thumbnailVersion: 'cached', thumbnailPositionX: 0.5 }
  const list = spyOn(peopleApi, 'listFaces').mockResolvedValue({ items: [], files: [cached], total: 1, revision: 7, person: main })
  globalThis.fetch = async (path, options) => {
    if (path.endsWith('/thumbnail-settings') && options.method === 'PUT') {
      return Response.json({ status: 'ready', timestampMs: null, thumbnailVersion: 'editor', x: 0.2, y: 0.8 })
    }
    if (path.includes('/thumbnail?')) return new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/webp' } })
    return new Response(null, { status: 404 })
  }
  const noop = () => {}
  let state
  function Panel({ frames }) {
    state = useFaceList({ allowed: true, faceView: 'person', personId: 'one', frames, onWithdrawal: noop })
    const file = state.data?.files[0]
    return file ? createElement(FileCover, { file }) : null
  }
  const show = frames => act(async () => root.render(createElement(Panel, { frames })))
  await show(false)
  await show(true)
  await show(false)
  assert.equal(state.data.files[0].thumbnailVersion, 'cached')
  await act(async () => saveThumbnailSettings({ id: cached.id, previous: {
    status: 'ready', timestampMs: null, thumbnailVersion: 'editor', x: 0.4, y: 0.6,
  }, value: { x: 0.2, y: 0.8 }, report: noop, signal: new AbortController().signal }))
  assert.equal(state.data.files[0].thumbnailVersion, 'editor')
  assert.equal(window.document.querySelector('img').style.objectPosition, '20% 80%')
  await show(true)
  assert.equal(state.data.files[0].thumbnailPositionY, 0.8)
  await show(false)
  assert.equal(window.document.querySelector('img').style.objectPosition, '20% 80%')
  assert.equal(list.mock.calls.length, 2)
})

test('people and face pagination reads the latest revision and clamps after a refresh shrinks the list', async () => {
  const { root } = reviewDom()
  const { usePeopleList, useFaceList } = await vite.ssrLoadModule('/src/modules/ai/people/people-list-hooks.ts')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  let revision = 1
  let total = 120
  const calls = []
  for (const method of ['listPeople', 'listFaces']) {
    spyOn(peopleApi, method).mockImplementation(async ({ offset, revision: requestedRevision }) => {
      calls.push({ method, offset, requestedRevision })
      return { items: [], total, revision, person: null }
    })
  }
  const noop = () => {}
  let people, faces
  function Panel() {
    people = usePeopleList({ allowed: true, mode: 'unified', hidden: false, query: '', onWithdrawal: noop })
    faces = useFaceList({ allowed: true, faceView: 'review', personId: null, onWithdrawal: noop })
    return null
  }
  await act(async () => root.render(createElement(Panel)))
  await act(async () => { people.setOffset(40); faces.setOffset(40) })
  revision++
  await act(async () => { people.setOffset(80); faces.setOffset(80) })
  assert.ok(calls.filter(call => call.offset === 80).every(call => call.requestedRevision === undefined))
  assert.equal(people.data.revision, 2)
  assert.equal(faces.data.revision, 2)
  total = 50
  revision++
  await act(async () => { people.refresh(); faces.refresh() })
  assert.equal(people.offset, 40)
  assert.equal(faces.offset, 40)
  assert.equal(people.data.revision, 3)
  assert.equal(faces.data.revision, 3)
  assert.equal(people.error, false)
  assert.equal(faces.error, false)
})

test('face controls refuse edits spanning model scopes', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const html = renderToStaticMarkup(createElement(FaceControls, {
    context: 'review', faces: [face, { ...face, id: 'other-face', profileId: 'model-s' }], person: null, busy: false, run: async () => true,
  }))
  assert.match(html, /Select faces from one model/)
  assert.doesNotMatch(html, /<button/)
})

test('face controls enforce the 100-face action boundary', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const faces = Array.from({ length: 101 }, (_, index) => ({ ...face, id: `face-${index}`, personId: main.id }))
  const props = { context: 'person', person: main, busy: false, run: async () => true }
  const allowed = renderToStaticMarkup(createElement(FaceControls, { ...props, faces: faces.slice(0, 100) }))
  const blocked = renderToStaticMarkup(createElement(FaceControls, { ...props, faces }))
  assert.match(allowed, /<button/)
  assert.match(blocked, /Select at most 100 faces/)
  assert.doesNotMatch(blocked, /<button/)
})

test('naming offers an explicit link only to a visible identity from another model', async () => {
  const { PersonControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  const source = person('local', null)
  const identity = (id, profileId, hidden = false) => ({ ...person(id, 'Ada'), kind: 'identity', identityId: id,
    clusterIds: [`cluster-${id}`], profileIds: [profileId], hidden })
  const items = [identity('existing', 'model-s'), identity('same-scope', 'model-a'), identity('hidden', 'model-s', true)]
  spyOn(peopleApi, 'listPeople').mockImplementation(async () => ({ items, total: items.length, revision: 3 }))
  spyOn(peopleApi, 'previewLink').mockImplementation(async ({ revision }) => ({ revision, sourceFiles: 2, targetFiles: 3, overlap: 1, uniqueFiles: 4, conflict: false }))
  const writes = []
  await act(async () => root.render(createElement(PersonControls, { person: source, revision: 3, busy: false, run: async action => { writes.push(action); return true } })))
  const click = async label => {
    const node = [...window.document.querySelectorAll('button, label')].find(item => item.textContent.trim() === label)
    assert.ok(node, label)
    await act(async () => (node.querySelector('input') ?? node).click())
  }
  await click('Name group')
  assert.match(window.document.querySelector('dialog').textContent, /same name without being linked/)
  await click('Link to an existing person')
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
  const options = window.document.querySelectorAll('dialog fieldset > div.max-h-48 input[type=radio]')
  assert.equal(options.length, 1)
  assert.equal(writes.length, 0)
  await act(async () => options[0].click())
  const preview = window.document.querySelector('[aria-label="Link impact"]')
  assert.match(preview.textContent, /Source group.*Unknown model.*Destination.*Unknown model/)
  assert.match(preview.textContent, /Files in this group2.*Files in destination3.*Files in both1.*Unique files after linking4/)
  await click('Link group')
  assert.deepEqual(writes, [{ type: 'link', clusterId: 'local', identityId: 'existing' }])
})

test('unlinking a hidden group sends explicit reveal confirmation', async () => {
  const { PersonControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { window, root } = reviewDom()
  const writes = []
  const linked = { ...main, identityId: 'identity', hidden: true }
  await act(async () => root.render(createElement(PersonControls, { person: linked, revision: 3, busy: false, run: async action => { writes.push(action); return true } })))
  const unlink = [...window.document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Unlink group')
  await act(async () => unlink.click())
  const dialog = window.document.querySelector('dialog')
  const submit = dialog.querySelector('button[type=submit]')
  assert.equal(submit.disabled, true)
  await act(async () => dialog.querySelector('input[type=checkbox]').click())
  await act(async () => submit.click())
  assert.deepEqual(writes, [{ type: 'unlink', clusterId: main.id, revealHidden: true }])
})


async function chooseControl(window, label) {
  const node = [...window.document.querySelectorAll('button, label')].find(item => item.textContent.trim() === label)
  assert.ok(node, label)
  await act(async () => (node.querySelector('input') ?? node).click())
}

async function waitForSavedNames() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)) })
}

test('linking a saved name requires a fresh nonconflicting preview, and hidden names cannot be chosen', async () => {
  const { PersonControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  const calls = []
  spyOn(peopleApi, 'searchDetached').mockImplementation(async () => {
    calls.push('read')
    return { total: 3, revision: 3, items: [{ id: 'saved', name: 'Ada Saved', hidden: false }, { id: 'other', name: 'Other Saved', hidden: false }, { id: 'private', name: 'Hidden Saved', hidden: true }] }
  })
  const previews = []
  spyOn(peopleApi, 'previewLink').mockImplementation(selection => new Promise(resolve => { previews.push({ selection, resolve }) }))
  const writes = []
  const source = person('local', null)
  const render = revision => act(async () => root.render(createElement(PersonControls, { person: source, revision, busy: false, run: async action => { writes.push(action); return true } })))
  await render(3)
  await chooseControl(window, 'Name group')
  assert.deepEqual(calls, [])
  await chooseControl(window, 'Link to a saved name without an album')
  await waitForSavedNames()
  assert.doesNotMatch(window.document.querySelector('dialog').textContent, /Hidden Saved/)
  const submit = () => window.document.querySelector('dialog button[type="submit"]')
  const impact = { revision: 3, sourceFiles: 2, targetFiles: 0, overlap: 0, uniqueFiles: 2, conflict: false }
  await chooseControl(window, 'Ada Saved · No album')
  assert.equal(submit().disabled, true, 'pending preview cannot be submitted')
  await chooseControl(window, 'Other Saved · No album')
  assert.equal(previews[0].selection.signal.aborted, true)
  await act(async () => previews[0].resolve(impact))
  assert.equal(submit().disabled, true, 'aborted preview cannot enable a different target')
  await act(async () => previews[1].resolve({ ...impact, conflict: true }))
  assert.equal(submit().disabled, true, 'conflicts prevent linking')
  assert.match(window.document.querySelector('dialog').textContent, /conflicts with existing People decisions/)
  await chooseControl(window, 'Ada Saved · No album')
  await act(async () => previews[2].resolve(impact))
  assert.equal(submit().disabled, false)
  await render(4)
  assert.equal(submit().disabled, true, 'a new revision requires a new preview')
  await act(async () => previews[3].resolve({ ...impact, revision: 4 }))
  assert.match(window.document.querySelector('[aria-label="Link impact"]').textContent, /No model group.*Files in destination0.*Files in both0/)
  assert.deepEqual(writes, [], 'successful preview does not link until explicitly confirmed')
  await chooseControl(window, 'Link group')
  assert.deepEqual(writes, [{ type: 'link', clusterId: 'local', identityId: 'saved' }])
})

test('saved-name management is on demand and deletion requires irreversible confirmation', async () => {
  const { DetachedPeopleManager } = await vite.ssrLoadModule('/src/modules/ai/people/detached-people-manager.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  let reads = 0
  const writes = []
  spyOn(peopleApi, 'searchDetached').mockImplementation(async () => {
    reads += 1
    const items = writes.length ? [] : [{ id: 'saved', name: 'Ada Saved', hidden: true }]
    return { total: items.length, items, revision: 3 + writes.length }
  })
  spyOn(peopleApi, 'deleteDetached').mockImplementation(async ({ identityId, revision }) => {
    writes.push({ identityId, revision })
    return { revision: 4 }
  })
  let changes = 0
  await act(async () => root.render(createElement(DetachedPeopleManager, { disabled: false, onChange: () => { changes += 1 } })))
  assert.equal(reads, 0)
  await chooseControl(window, 'Manage saved names')
  await waitForSavedNames()
  assert.match(window.document.querySelector('dialog').textContent, /Ada Saved · Hidden/)
  await chooseControl(window, 'Delete')
  assert.match(window.document.querySelector('dialog').textContent, /can’t be undone/)
  assert.deepEqual(writes, [])
  await chooseControl(window, 'Cancel')
  await chooseControl(window, 'Delete')
  await chooseControl(window, 'Delete permanently')
  await waitForSavedNames()
  assert.deepEqual(writes, [{ identityId: 'saved', revision: 3 }])
  assert.equal(changes, 1)
  assert.match(window.document.querySelector('dialog').textContent, /No saved names without an album/)
})

test('album header renames and hides or shows through the person action menu', async () => {
  const { AlbumHeader } = await vite.ssrLoadModule('/src/modules/ai/people/album-header.tsx')
  const { window, root } = reviewDom()
  const writes = []
  const album = { ...main, kind: 'identity', identityId: 'identity', clusterIds: ['cluster-a'] }
  const render = person => act(async () => root.render(createElement(AlbumHeader, { person, revision: 7, busy: false, cover: { faceId: person.coverId, loading: false }, headingRef: { current: null }, onBrowse() {}, run: async action => { writes.push(action); return true } })))
  const clickText = async text => {
    const button = [...window.document.querySelectorAll('button')].find(item => item.textContent.trim() === text)
    assert.ok(button, text)
    await act(async () => button.click())
  }
  await render(album)
  assert.equal(window.document.querySelector('h1').textContent, 'Ada')
  await act(async () => window.document.querySelector('button[aria-label="Rename person"]').click())
  const input = window.document.querySelector('dialog input[data-rename]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'Ada Lovelace')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await clickText('Save name')
  assert.deepEqual(writes[0], { type: 'rename', personId: 'cluster-a', name: 'Ada Lovelace' })
  await act(async () => window.document.querySelector('button[aria-label="Person actions"]').click())
  await clickText('Hide person')
  await clickText('Hide person')
  assert.deepEqual(writes[1], { type: 'hide', personId: 'cluster-a', hidden: true })
  await render({ ...album, hidden: true })
  await act(async () => window.document.querySelector('button[aria-label="Person actions"]').click())
  await clickText('Show person')
  await clickText('Show person')
  assert.deepEqual(writes[2], { type: 'hide', personId: 'cluster-a', hidden: false })
})

test('renaming keeps the album open without invalidating its cover', async () => {
  const crops = await fakePeopleCrops()
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.HTMLImageElement.prototype.decode = async () => {}
  const coverId = 'rename-cover'
  const album = { ...main, kind: 'identity', id: 'identity', identityId: 'identity', coverId }
  const nextAlbum = Promise.withResolvers()
  const writes = []
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 7, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockImplementation(async () => writes.length > 0 ? nextAlbum.promise : { items: [], total: 0, revision: 7, person: album })
  spyOn(peopleApi, 'postAction').mockImplementation(async ({ action }) => { writes.push(action); return { revision: 8 } })
  const coverSrc = () => window.document.querySelector('header .private-thumbnail[data-ready="true"] img')?.getAttribute('src')
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?identityId=identity'] }, createElement(PeoplePage))))
  const firstSrc = coverSrc()
  assert.ok(firstSrc?.startsWith('blob:'))
  assert.equal(crops.requests(), 1)
  await act(async () => window.document.querySelector('button[aria-label="Rename person"]').click())
  const input = window.document.querySelector('dialog input[data-rename]')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'Clara')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await chooseControl(window, 'Save name')
  assert.equal(writes.length, 1)
  assert.equal(window.document.querySelector('h1').textContent, 'Ada')
  assert.ok(window.document.querySelector('header .skeleton-bone'))
  assert.equal(coverSrc(), undefined)
  assert.equal(crops.requests(), 1)

  await act(async () => nextAlbum.resolve({ items: [], total: 0, revision: 8, person: { ...album, name: 'Clara' } }))
  assert.equal(window.document.querySelector('h1').textContent, 'Clara')
  assert.doesNotMatch(window.document.body.textContent, /Face unavailable/)
  assert.ok(coverSrc()?.startsWith('blob:'))
  assert.equal(coverSrc(), firstSrc)
  assert.equal(crops.requests(), 1)
})

test('cover chooser writes the selected crop against its owning cluster', async () => {
  const { AlbumCoverButton } = await vite.ssrLoadModule('/src/modules/ai/people/album-grid.tsx')
  const { window, root } = reviewDom()
  const album = { ...main, kind: 'identity', clusterIds: ['cluster-a', 'cluster-b'] }
  const faces = [
    { ...face, id: 'crop-a', personId: 'cluster-a' },
    { ...face, id: 'crop-b', personId: 'cluster-b', profileId: 'model-b' },
    { ...face, id: 'unrelated', personId: 'cluster-other' },
  ]
  const actions = []
  await act(async () => root.render(createElement(AlbumCoverButton, { faces, person: album, busy: false, run: async action => { actions.push(action); return true } })))
  await act(async () => window.document.querySelector('button[aria-label="Set as cover"]').click())
  const dialog = window.document.querySelector('dialog')
  const radios = dialog.querySelectorAll('input[type="radio"]')
  assert.equal(radios.length, 2)
  assert.equal(dialog.querySelector('button[type="submit"]').disabled, true)
  await act(async () => radios[1].click())
  await act(async () => dialog.querySelector('button[type="submit"]').click())
  assert.deepEqual(actions, [{ type: 'cover', personId: 'cluster-b', faceId: 'crop-b' }])
})

test('album masonry reserves proportional heights and never widens an orphan to the full gallery', async () => {
  const { albumColumnMetrics, albumTileStyle } = await vite.ssrLoadModule('/src/modules/ai/people/album-masonry.ts')
  const desktop = albumColumnMetrics(1600)
  const mobile = albumColumnMetrics(328)
  assert.equal(desktop.columns, 7)
  assert.ok(desktop.tileWidth < 240)
  assert.equal(mobile.columns, 2)
  assert.equal(mobile.tileWidth, 160)
  const portrait = albumTileStyle({ mediaWidth: 720, mediaHeight: 1280 }, mobile.tileWidth)
  const landscape = albumTileStyle({ mediaWidth: 1280, mediaHeight: 720 }, mobile.tileWidth)
  assert.deepEqual(portrait, { aspectRatio: 9 / 16, gridRowEnd: 'span 37' })
  assert.deepEqual(landscape, { aspectRatio: 16 / 9, gridRowEnd: 'span 13' })
  assert.deepEqual(albumTileStyle(undefined, mobile.tileWidth), { aspectRatio: 1, gridRowEnd: 'span 21' })
})

test('person album deduplicates files across model groups and checks availability only on open', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.requestAnimationFrame = callback => window.setTimeout(callback, 0)
  const album = { ...main, kind: 'identity', identityId: 'one', clusterIds: ['cluster-a', 'cluster-b'], profileIds: ['model-a', 'model-b'], photoCount: 2 }
  const rows = [
    { ...face, id: 'crop-a', fileId: 'file-one', personId: 'cluster-a', date: '2026-06-02T12:00:00Z', slot: 0 },
    { ...face, id: 'crop-b', fileId: 'file-one', personId: 'cluster-b', profileId: 'model-b', date: '2026-06-02T12:00:00Z', slot: 1 },
    { ...face, id: 'crop-c', fileId: 'file-two', personId: 'cluster-a', date: '2026-06-01T12:00:00Z', slot: 0 },
  ]
  const files = [
    { id: 'file-one', name: 'First photo.jpg', mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: rows[0].date },
    { id: 'file-two', name: 'Second photo.jpg', mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: rows[2].date },
  ]
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 7, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockResolvedValue({ items: rows, files, total: 2, revision: 7, person: album })
  const writes = []
  spyOn(peopleApi, 'postAction').mockImplementation(async ({ revision, action }) => { writes.push({ revision, action }); return { revision: 8 } })
  const requests = []
  globalThis.fetch = async path => {
    requests.push(String(path))
    if (String(path).includes('/availability')) return Response.json({ available: true })
    if (String(path).includes('/preview-token')) return Response.json({ path: '/preview' })
    return new Response('', { status: 404 })
  }
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?clusterId=one'] }, createElement(PeoplePage))))
  assert.equal(requests.filter(path => path.includes('/availability')).length, 0)
  const photos = [...window.document.querySelectorAll('button[data-photo]')]
  assert.deepEqual(photos.map(button => button.getAttribute('aria-label')), files.map(file => `View ${file.name}`))
  assert.ok(photos.every(button => button.querySelector('.file-thumbnail')), 'each tile uses the full-file Gallery thumbnail')
  assert.ok(window.document.querySelector('.album-days > section') === null)
  const tile = photos[0]
  assert.ok(tile, 'the first full-file thumbnail opens the viewer')
  await act(async () => tile.click())
  const dialog = window.document.querySelector('dialog.media-viewer')
  assert.ok(dialog, 'opens the shared Gallery MediaViewer')
  assert.ok(dialog.querySelector('[aria-label="Set as cover"]') === null)
  assert.ok(dialog.querySelector('[aria-label="Photo information"]') === null)
  const details = dialog.querySelector('button[aria-label="File details"]')
  assert.ok(details, 'the shared viewer exposes file details in People')
  await act(async () => details.click())
  assert.equal(details.getAttribute('aria-expanded'), 'true')
  assert.ok(dialog.querySelector('aside[aria-label="File details"]'))
  await act(async () => dialog.querySelector('button[aria-label="Close details"]').click())
  assert.equal(details.getAttribute('aria-expanded'), 'false')
  assert.ok(dialog.querySelector('aside[aria-label="File details"]') === null)
  assert.ok(requests.some(path => path.includes('/file-one/availability')))
  await act(async () => dialog.querySelector('button[aria-label="Close preview"]').click())
  await act(async () => window.document.querySelector('button[aria-label="Actions for First photo.jpg"]').click())
  await act(async () => window.document.querySelector('button[aria-label="Set as cover"]').click())
  const coverDialog = window.document.querySelector('dialog')
  assert.equal(coverDialog.querySelectorAll('input[type="radio"]').length, 2)
  await act(async () => coverDialog.querySelectorAll('input[type="radio"]')[1].click())
  await act(async () => coverDialog.querySelector('button[type="submit"]').click())
  assert.deepEqual(writes, [{ revision: 7, action: { type: 'cover', personId: 'cluster-b', faceId: 'crop-b' } }])
})

test('ignoring and restoring a face in the People inspector does not restart the open video', async () => {
  await fakeFileCovers()
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { watchThumbnailSession } = await vite.ssrLoadModule('/src/lib/thumbnail-session.ts')
  const originalBroadcastChannel = globalThis.BroadcastChannel
  let stopWatching
  onTestFinished(async () => {
    await act(async () => stopWatching?.())
    globalThis.BroadcastChannel = originalBroadcastChannel
  })
  const { window, root } = reviewDom()
  const { document } = window
  window.localStorage.setItem('9drive.user', JSON.stringify({ id: 'owner', role: 'admin' }))
  window.HTMLMediaElement.prototype.load = function () {}
  window.HTMLMediaElement.prototype.pause = function () {
    Object.defineProperty(this, 'paused', { configurable: true, value: true })
  }
  const channels = new Set()
  globalThis.BroadcastChannel = class {
    constructor() { channels.add(this) }
    postMessage(data) {
      for (const peer of channels) if (peer !== this) queueMicrotask(() => peer.onmessage?.({ data }))
    }
    close() { channels.delete(this) }
  }
  stopWatching = watchThumbnailSession()

  let revision = 7, ignored = false, previewRequests = 0
  const task = 'face.analysis'
  const date = '2026-06-02T12:00:00Z'
  const clip = { id: 'clip', name: 'Clip.mp4', mimeType: 'video/mp4', thumbnailVersion: '1', createdAt: date }
  const rows = [{ ...face, id: 'other-crop', fileId: clip.id, date }, { ...face, fileId: 'photo', date }]
  const files = [clip, { id: 'photo', name: 'Photo.jpg', mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: date }]
  const albumReads = []
  spyOn(peopleApi, 'getStatus').mockImplementation(async () => ({ enabled: true, indexing: true, revision, mergeQuestions: [] }))
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockImplementation(async () => {
    albumReads.push(revision)
    return { items: rows, files, total: 2, revision, person: main }
  })
  globalThis.fetch = async (url, request) => {
    const { pathname } = new URL(String(url), window.location.href)
    if (pathname.endsWith('/availability')) return Response.json({ available: true })
    if (pathname.endsWith('/preview-token')) {
      previewRequests++
      return Response.json({ path: '/preview/clip', version: '1' })
    }
    if (pathname.endsWith('/media.json')) return Response.json({ state: 'original', safeOriginal: true })
    if (pathname.endsWith('/policy')) return Response.json({ videoFaceEnabled: true })
    if (pathname.endsWith('/frame-action')) {
      const input = JSON.parse(request.body)
      assert.equal(input.revision, revision)
      ignored = input.action.type === 'ignore'
      return Response.json({ revision: ++revision })
    }
    if (pathname.endsWith('/results')) {
      const box = [0.2, 0.2, 0.6, 0.6], score = 0.95
      const frame = { box, score, frameIndex: 1, timestampMs: 1700,
        person: { id: face.id, name: ignored ? null : 'Ada', profileId: face.profileId, revision, ignored } }
      const detections = [{ box: { box, score, label: 'Face' }, isFace: true, frames: [frame] }]
      const model = { modelId: 'model', modelRevision: 'v1' }
      return Response.json({ tasks: [{ task, jobs: [{ ...model, id: 'face-job', task, status: 'completed', isVideo: true,
        resultId: 'faces', multiFrame: true, updatedAt: date, output: { detections }, published: { ...model, completedAt: date } }] }] })
    }
    return new Response(null, { status: 404 })
  }

  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?clusterId=one'] }, createElement(PeoplePage))))
  const click = element => act(async () => element.click())
  await click(document.querySelector('[data-photo="clip"]'))
  const video = () => document.querySelector('dialog.media-viewer video')
  for (let tick = 0; tick < 50 && !video(); tick++) await act(async () => new Promise(resolve => setTimeout(resolve, 10)))
  const player = video()
  assert.ok(player)
  Object.defineProperties(player, { readyState: { value: 2 }, duration: { value: 60 } })
  const source = player.getAttribute('src')
  assert.match(source, /\/preview\/clip$/)
  await click(document.querySelector('button[aria-label="File details"]'))
  const inspector = document.querySelector('aside.media-details')
  const button = (text, scope = inspector) => [...scope.querySelectorAll('button')].find(control => control.textContent === text)
  await click(button('AI results'))
  const detectionHeader = [...inspector.querySelectorAll('button[aria-expanded]')]
    .find(control => control.textContent.startsWith('Face & object detection'))
  assert.equal(detectionHeader.getAttribute('aria-expanded'), 'true')
  const expectPreview = (time, paused) => {
    assert.ok(video() === player, 'the original video element stays mounted')
    assert.equal(player.getAttribute('src'), source)
    assert.equal(player.currentTime, time)
    assert.equal(player.paused, paused)
    assert.equal(previewRequests, 1)
  }
  Object.defineProperty(player, 'paused', { configurable: true, value: false })
  player.currentTime = 6.25
  await click(button('Ignore face'))
  await click(button('Ignore face', inspector.querySelector('dialog')))
  expectPreview(6.25, false)
  player.pause()
  player.currentTime = 8.75
  await click(button('Restore'))
  await click(button('Restore face', inspector.querySelector('dialog')))
  expectPreview(8.75, true)
  assert.deepEqual(albumReads, [7, 8, 9])
  Object.defineProperty(player, 'paused', { configurable: true, value: false })
  await click(button('Show'))
  expectPreview(1.7, true)
})

test('frame tab opens the source even when selected and uses the exact crop for the cover', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.requestAnimationFrame = callback => window.setTimeout(callback, 0)
  const album = { ...main, kind: 'identity', identityId: 'one', clusterIds: ['cluster-a', 'cluster-b'], profileIds: ['model-a', 'model-b'], photoCount: 2 }
  const rows = [
    { ...face, id: 'crop-a', fileId: 'file-one', fileIndex: 0, personId: 'cluster-a', timestampMs: 1000 },
    { ...face, id: 'crop-b', fileId: 'file-one', fileIndex: 0, personId: 'cluster-b', profileId: 'model-b', timestampMs: 2000 },
    { ...face, id: 'crop-c', fileId: 'file-two', fileIndex: 1, personId: 'cluster-a' },
  ]
  const files = ['one', 'two'].map(id => ({ id: `file-${id}`, name: `${id}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-06-01T12:00:00Z' }))
  const calls = [], writes = [], requests = []
  const mediaRead = Promise.withResolvers()
  const framesRead = Promise.withResolvers()
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 99, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockImplementation(async options => {
    calls.push({ frames: options.frames, offset: options.offset ?? 0 })
    await (options.frames ? framesRead.promise : mediaRead.promise)
    return { items: rows, files, total: options.frames ? 3 : 2, frameTotal: 3, revision: 7, person: album }
  })
  spyOn(peopleApi, 'postAction').mockImplementation(async ({ revision, action }) => { writes.push({ revision, action }); return { revision: 8 } })
  globalThis.fetch = async path => {
    requests.push(String(path))
    if (String(path).includes('/availability')) return Response.json({ available: true })
    if (String(path).includes('/preview-token')) return Response.json({ path: '/preview' })
    return new Response('', { status: 404 })
  }
  let search = ''
  function LocationProbe() { search = useLocation().search; return null }
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?clusterId=one'] }, createElement(PeoplePage), createElement(LocationProbe))))
  const document = window.document
  assert.ok(document.querySelector('.skeleton header .rounded-full'))
  assert.ok(document.querySelector('.skeleton .album-tabs'))
  assert.equal(document.querySelectorAll('.skeleton .album-days .album-tile').length, 4)
  assert.doesNotMatch(document.body.textContent, /Loading album/)
  await act(async () => mediaRead.resolve())
  assert.equal(window.document.querySelectorAll('button[data-photo]').length, 2)
  assert.equal(requests.filter(path => path.includes('/availability')).length, 0)
  const framesTab = [...window.document.querySelectorAll('button')].find(button => /face frames/i.test(button.textContent))
  assert.ok(framesTab, 'detail offers a Face frames tab')
  assert.match(framesTab.textContent, /3/)
  await act(async () => framesTab.click())
  assert.equal(new URLSearchParams(search).get('frames'), '1')
  assert.equal(document.querySelector('#people-detail-title').textContent, 'Ada')
  assert.match(framesTab.textContent, /3/)
  assert.equal(document.querySelectorAll('.skeleton .folio-files .folio-thumb').length, 3)
  const mediaTab = document.querySelector('.album-tabs button:first-child')
  await act(async () => mediaTab.click())
  assert.equal(document.querySelectorAll('button[data-photo]').length, 2)
  await act(async () => framesRead.resolve())
  await act(async () => framesTab.click())
  assert.deepEqual(calls, [{ frames: false, offset: 0 }, { frames: true, offset: 0 }])
  assert.equal(window.document.querySelectorAll('button[data-frame]').length, 3)
  assert.equal(requests.filter(path => path.includes('/availability')).length, 0)
  const selectAll = [...window.document.querySelectorAll('label')].find(label => label.textContent.includes('Select all')).querySelector('input')
  await act(async () => selectAll.click())
  assert.match(window.document.body.textContent, /3 selected/)
  assert.match(window.document.body.textContent, /Select faces from one model group/)
  const clear = [...window.document.querySelectorAll('button')].find(button => button.textContent.trim() === 'Clear')
  await act(async () => clear.click())
  assert.equal(selectAll.checked, false)
  const crop = () => window.document.querySelector('button[data-frame="crop-b"]')
  const checkbox = crop().closest('article').querySelector('input[type="checkbox"]')
  assert.ok(checkbox, 'each crop has its own selection checkbox')
  await act(async () => checkbox.click())
  assert.equal(checkbox.checked, true)
  assert.ok(window.document.querySelector('dialog.media-viewer') === null)
  await act(async () => crop().click())
  const dialog = window.document.querySelector('dialog.media-viewer')
  assert.ok(dialog, 'clicking a selected crop opens the shared viewer')
  assert.match(dialog.textContent, /one\.jpg/)
  assert.match(dialog.textContent, /1 \/ 2/)
  assert.ok(dialog.querySelector('button[aria-label="File details"]'))
  assert.ok(dialog.querySelector('button[aria-label="Set as cover"]') === null)
  assert.ok(requests.some(path => path.includes('/file-one/availability')))
  await act(async () => dialog.querySelector('button[aria-label="Close viewer"], button[aria-label="Close preview"]').click())
  assert.ok(crop().closest('article').querySelector('input[type="checkbox"]').checked)
  await chooseControl(window, 'Use as cover')
  const cover = window.document.querySelector('dialog')
  assert.ok(cover)
  await act(async () => cover.querySelector('button[type="submit"]').click())
  assert.deepEqual(writes, [{ revision: 7, action: { type: 'cover', personId: 'cluster-b', faceId: 'crop-b' } }])
})

test('People checks originals only in the photo viewer and recovers from a missing file', async () => {
  await fakeFileCovers()
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.requestAnimationFrame = callback => window.setTimeout(callback, 0)
  const rows = [{ ...face, date: null }, { ...face, id: 'face-two', fileId: 'file-two', date: null }]
  const files = rows.map((row, index) => ({ id: row.fileId, name: `Photo ${index + 1}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-06-01T12:00:00Z' }))
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 1, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockResolvedValue({ items: rows, files, total: 2, revision: 1, person: main })
  const requests = []
  let firstAvailable = false
  globalThis.fetch = async (path) => {
    requests.push(String(path))
    if (String(path).includes('/availability')) return Response.json({ available: firstAvailable || String(path).includes('file-two') })
    if (String(path).includes('/preview-token')) return Response.json({ path: '/preview' })
    return new Response('', { status: 404 })
  }
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?clusterId=one'] }, createElement(PeoplePage))))
  assert.equal(window.document.querySelectorAll('button[data-photo]').length, 2)
  assert.equal(requests.filter(path => path.includes('/availability')).length, 0)
  await act(async () => window.document.querySelector('button[data-photo]').click())
  let dialog = window.document.querySelector('dialog')
  assert.match(dialog.textContent, /File unavailable/)
  assert.ok(dialog.querySelector('img') === null)
  assert.ok(dialog.querySelector('[aria-label="Photo information"]') === null)
  assert.doesNotMatch(dialog.textContent, /Open in Gallery|Faces in this photo/)
  assert.equal(requests.filter(path => path.includes('/preview-token')).length, 0)
  firstAvailable = true
  const retry = [...dialog.querySelectorAll('button')].find(button => /try again|retry/i.test(button.textContent))
  assert.ok(retry, 'missing files can be retried')
  await act(async () => retry.click())
  assert.doesNotMatch(dialog.textContent, /File unavailable/)
  assert.equal(requests.filter(path => path.includes('/file/availability')).length, 2)
  await act(async () => dialog.querySelector('button[aria-label="Next item"]').click())
  dialog = window.document.querySelector('dialog')
  assert.doesNotMatch(dialog.textContent, /File unavailable/)
  assert.ok(dialog.matches('.media-viewer'))
  assert.ok(requests.some(path => path.includes('/file-two/preview-token')))
  await act(async () => dialog.querySelector('button[aria-label="Close viewer"], button[aria-label="Close preview"]').click())
  assert.ok(window.document.querySelector('dialog') === null)
})


test('album viewer navigates across pages in both directions using the list revision', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.requestAnimationFrame = callback => window.setTimeout(callback, 0)
  const album = { ...main, kind: 'identity', identityId: 'one', clusterIds: ['cluster-a', 'cluster-b'], profileIds: ['model-a', 'model-b'], photoCount: 41 }
  const files = Array.from({ length: 41 }, (_, index) => ({ id: `file-${index}`, name: `Photo ${index}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-06-01T12:00:00Z' }))
  const rows = files.map((file, index) => ({ ...face, id: `crop-${index}`, fileId: file.id, personId: index === 40 ? 'cluster-b' : 'cluster-a', profileId: index === 40 ? 'model-b' : 'model-a', date: file.createdAt, slot: 0 }))
  const calls = []
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 99, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockImplementation(async options => {
    calls.push({ offset: options.offset ?? 0, revision: options.revision })
    const offset = options.offset ?? 0
    return { items: rows.slice(offset, offset + 40), files: files.slice(offset, offset + 40), total: 41, revision: 7, person: album }
  })
  globalThis.fetch = async path => {
    if (String(path).includes('/availability')) return Response.json({ available: true })
    if (String(path).includes('/preview-token')) return Response.json({ path: '/preview' })
    return new Response('', { status: 404 })
  }
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?clusterId=one'] }, createElement(PeoplePage))))
  const tile = window.document.querySelector('button[data-photo="file-39"]')
  assert.ok(tile)
  await act(async () => tile.click())
  const dialog = () => window.document.querySelector('dialog.media-viewer')
  assert.match(dialog().textContent, /40 \/ 41/)
  await act(async () => dialog().querySelector('button[aria-label="Next item"]').click())
  assert.match(dialog().textContent, /Photo 40\.jpg/)
  assert.match(dialog().textContent, /41 \/ 41/)
  assert.ok(calls.some(call => call.offset === 40 && call.revision === 7))
  await act(async () => dialog().querySelector('button[aria-label="Previous item"]').click())
  assert.match(dialog().textContent, /Photo 39\.jpg/)
  assert.match(dialog().textContent, /40 \/ 41/)
  assert.ok(calls.some(call => call.offset === 0 && call.revision === 7))
})

test('unified album frame decisions use the owning cluster and list revision; mixed groups cannot be edited', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  const album = { ...main, kind: 'identity', identityId: 'one', clusterIds: ['cluster-a', 'cluster-b'], profileIds: ['model-a', 'model-b'], photoCount: 2 }
  const rows = [
    { ...face, id: 'a1', fileId: 'file-one', fileIndex: 0, personId: 'cluster-a' },
    { ...face, id: 'a2', fileId: 'file-one', fileIndex: 0, personId: 'cluster-a' },
    { ...face, id: 'b1', fileId: 'file-two', fileIndex: 1, personId: 'cluster-b', profileId: 'model-b' },
  ]
  const files = ['one', 'two'].map(id => ({ id: `file-${id}`, name: `${id}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-06-01T12:00:00Z' }))
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 99, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockResolvedValue({ items: rows, files, total: 3, frameTotal: 3, revision: 7, person: album })
  const writes = []
  spyOn(peopleApi, 'postAction').mockImplementation(async ({ revision, action }) => { writes.push({ revision, action }); return { revision: 8 } })
  globalThis.fetch = async () => new Response('', { status: 404 })
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?identityId=one&frames=1'] }, createElement(PeoplePage))))
  const select = async id => {
    const checkbox = window.document.querySelector(`button[data-frame="${id}"]`).closest('article').querySelector('input[type="checkbox"]')
    await act(async () => checkbox.click())
  }
  const click = async label => {
    const button = [...window.document.querySelectorAll('button')].find(item => item.textContent.trim() === label)
    assert.ok(button, label)
    await act(async () => button.click())
  }
  await select('a1')
  await select('b1')
  assert.match(window.document.body.textContent, /Select faces from one model group/)
  assert.ok(![...window.document.querySelectorAll('button')].some(item => item.textContent.trim() === 'Confirm faces'))
  assert.equal(writes.length, 0)
  await click('Clear')
  for (const label of ['Confirm faces', 'Reject faces']) {
    await select('a1')
    await select('a2')
    await click(label)
    assert.ok(window.document.querySelector('dialog'), 'decision requires confirmation')
    assert.equal(writes.length, label === 'Confirm faces' ? 0 : 1)
    await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  }
  assert.deepEqual(writes, [
    { revision: 7, action: { type: 'confirm', ids: ['a1', 'a2'], personId: 'cluster-a' } },
    { revision: 7, action: { type: 'reject', ids: ['a1', 'a2'], personId: 'cluster-a' } },
  ])
})

test('frame page opens at nonzero media index and navigates across its subset without replacing the grid', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.requestAnimationFrame = callback => window.setTimeout(callback, 0)
  const album = { ...main, kind: 'identity', identityId: 'one', clusterIds: ['cluster-a'], photoCount: 45 }
  const files = Array.from({ length: 45 }, (_, i) => ({ id: `file-${i}`, name: `Photo ${i}.jpg`, mimeType: 'image/jpeg', thumbnailVersion: '1', createdAt: '2026-06-01T12:00:00Z' }))
  const media = files.map((file, i) => ({ ...face, id: `media-${i}`, fileId: file.id, personId: 'cluster-a' }))
  const pageRows = [40, 41].map((i, index) => ({ ...face, id: `frame-${i}`, fileId: files[20 + index].id, fileIndex: 20 + index, personId: 'cluster-a' }))
  const calls = []
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 9, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockImplementation(async options => {
    const offset = options.offset ?? 0
    calls.push({ frames: !!options.frames, offset, revision: options.revision })
    if (options.frames) return { items: offset === 0 ? Array.from({ length: 40 }, (_, i) => ({ ...pageRows[0], id: `first-${i}` })) : pageRows, files: offset === 0 ? [files[20]] : files.slice(20, 22), total: 42, frameTotal: 42, revision: 7, person: album }
    return { items: media.slice(offset, offset + 40), files: files.slice(offset, offset + 40), total: 45, frameTotal: 42, revision: 7, person: album }
  })
  globalThis.fetch = async path => String(path).includes('/availability') ? Response.json({ available: true }) : String(path).includes('/preview-token') ? Response.json({ path: '/preview' }) : new Response('', { status: 404 })
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?identityId=one&frames=1'] }, createElement(PeoplePage))))
  const pager = window.document.querySelector('nav[aria-label="Faces pages"]')
  await act(async () => [...pager.querySelectorAll('button')].find(button => button.textContent.trim() === 'Next').click())
  assert.deepEqual(calls.map(({ frames, offset }) => ({ frames, offset })), [{ frames: true, offset: 0 }, { frames: true, offset: 40 }])
  const crop = () => window.document.querySelector('button[data-frame="frame-40"]')
  const checkbox = () => crop().closest('article').querySelector('input[type="checkbox"]')
  await act(async () => checkbox().click())
  await act(async () => crop().click())
  const dialog = () => window.document.querySelector('dialog.media-viewer')
  assert.match(dialog().textContent, /21 \/ 45/)
  assert.equal(calls.filter(call => !call.frames).length, 0)
  await act(async () => dialog().querySelector('button[aria-label="Next item"]').click())
  assert.match(dialog().textContent, /22 \/ 45/)
  assert.equal(calls.filter(call => !call.frames).length, 0)
  await act(async () => dialog().querySelector('button[aria-label="Next item"]').click())
  assert.match(dialog().textContent, /23 \/ 45/)
  assert.deepEqual(calls.filter(call => !call.frames), [{ frames: false, offset: 0, revision: 7 }])
  await act(async () => dialog().querySelector('button[aria-label="Previous item"]').click())
  assert.match(dialog().textContent, /22 \/ 45/)
  assert.equal(calls.filter(call => !call.frames).length, 1)
  await act(async () => dialog().querySelector('button[aria-label="Close viewer"], button[aria-label="Close preview"]').click())
  assert.ok(checkbox().checked)
  await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 10)) })
  assert.ok(window.document.activeElement === crop(), 'focus returns to the opening frame after navigating')
  assert.deepEqual([...window.document.querySelectorAll('button[data-frame]')].map(button => button.dataset.frame), ['frame-40', 'frame-41'])
  assert.match(window.document.querySelector('nav[aria-label="Faces pages"]').textContent, /Page 2 of 2/)
})

afterEach(() => mock.restore())
