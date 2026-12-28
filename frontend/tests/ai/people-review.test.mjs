import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MemoryRouter } from 'react-router'
import { createServer } from 'vite'

let vite, createRoot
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
    resolve: { alias: {
      '@': fileURLToPath(new URL('../../src', import.meta.url)),
      '@file-image-tasks': fileURLToPath(new URL('../../src/file-image-tasks.ts', import.meta.url)),
    } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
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
  const html = renderToStaticMarkup(createElement(FaceControls, { faces: [face], person: null, busy: false, run: async () => true }))
  for (const label of ['Confirm suggested person: Ada', 'Reject suggested person: Ada', 'Confirm alternative person: Grace', 'Reject alternative person: Grace']) {
    assert.ok(html.includes(`aria-label="${label}"`), label)
  }
  assert.match(html, /Choose another person/)
  assert.match(html, /Dismiss suggestion/)
})

function reviewDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const original = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT, fetch: globalThis.fetch }
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage })
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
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

test('confirming or rejecting the alternative sends its ID, not the primary suggestion', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { window, root } = reviewDom()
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
  assert.match(window.document.body.textContent, /Couldn’t load People/)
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

test('worker, indexing and processing errors are separate', async () => {
  const { PeopleStatusBanners } = await vite.ssrLoadModule('/src/modules/ai/people/people-status-ui.tsx')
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
    faces: [face, { ...face, id: 'other-face', profileId: 'model-s' }], person: null, busy: false, run: async () => true,
  }))
  assert.match(html, /Select faces from one model/)
  assert.doesNotMatch(html, /<button/)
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
  const options = window.document.querySelectorAll('fieldset[disabled] input[type=radio], fieldset legend.sr-only + div input[type=radio]')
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

test('People checks originals only in the photo viewer and recovers from a missing file', async () => {
  const { default: PeoplePage } = await vite.ssrLoadModule('/src/modules/ai/people/page.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = reviewDom()
  window.requestAnimationFrame = callback => window.setTimeout(callback, 0)
  const rows = [{ ...face, date: null }, { ...face, id: 'face-two', fileId: 'file-two', date: null }]
  spyOn(peopleApi, 'getStatus').mockResolvedValue({ enabled: true, indexing: true, revision: 1, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, workerAvailable: true, healthy: true, mergeQuestions: [] })
  spyOn(peopleApi, 'listProfiles').mockResolvedValue([])
  spyOn(peopleApi, 'listFaces').mockResolvedValue({ items: rows, total: 2, revision: 1, person: main })
  const requests = []
  globalThis.fetch = async (path) => {
    requests.push(String(path))
    if (String(path).includes('/availability')) return Response.json({ available: String(path).includes('file-two') })
    if (String(path).includes('/preview-token')) return Response.json({ path: '/preview' })
    return new Response('', { status: 404 })
  }
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/?clusterId=one'] }, createElement(PeoplePage))))
  assert.equal(window.document.querySelectorAll('button[title="View original photo"]').length, 2)
  assert.equal(requests.filter(path => path.includes('/availability')).length, 0)
  await act(async () => window.document.querySelector('button[title="View original photo"]').click())
  let dialog = window.document.querySelector('dialog')
  assert.match(dialog.textContent, /File unavailable/)
  assert.ok(dialog.querySelector('img') === null)
  assert.ok(dialog.querySelector('[aria-label="Photo information"]') === null)
  assert.doesNotMatch(dialog.textContent, /Open in Gallery|Faces in this photo/)
  assert.equal(requests.filter(path => path.includes('/preview-token')).length, 0)
  await act(async () => dialog.querySelector('button[aria-label="Next photo"]').click())
  dialog = window.document.querySelector('dialog')
  assert.doesNotMatch(dialog.textContent, /File unavailable/)
  assert.match(dialog.textContent, /Open in Gallery|Faces in this photo/)
  assert.ok(requests.some(path => path.includes('/file-two/preview-token')))
  await act(async () => dialog.querySelector('button[aria-label="Close photo"]').click())
  assert.ok(window.document.querySelector('dialog') === null)
})

afterEach(() => mock.restore())
