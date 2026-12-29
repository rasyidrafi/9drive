import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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

const person = { id: 'person-a', name: 'Ada', kind: 'cluster', identityId: null, profileIds: ['model-a'], clusterIds: ['person-a'],
  provisional: false, hidden: false, coverId: null, manualCover: false, photoCount: 2 }
const face = { id: 'face-a', fileId: 'file-a', profileId: 'model-a', personId: null, confirmed: false, skipped: false,
  ignored: false, suggestion: person, alternative: null, date: '2026-05-01T00:00:00.000Z', slot: 0 }

function dom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const original = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.getElementById('root'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, original)
    window.close()
  })
  return { window, root }
}

test('ignored context offers only Restore, and restore keeps the selected faces in its confirmation', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const ignored = { ...face, ignored: true }
  const markup = renderToStaticMarkup(createElement(FaceControls, {
    context: 'ignored', faces: [ignored], person: null, busy: false, run: async () => true,
  }))
  assert.match(markup, /Restore faces/)
  for (const forbidden of ['Confirm faces', 'Reject faces', 'Move faces', 'Create person', 'Use as cover', 'Ignore faces'])
    assert.ok(!markup.includes(forbidden), forbidden)

  const { window, root } = dom()
  const writes = []
  await act(async () => root.render(createElement(FaceControls, {
    context: 'ignored', faces: [ignored], person: null, busy: false, run: async action => { writes.push(action); return true },
  })))
  await act(async () => [...window.document.querySelectorAll('button')].find(button => button.textContent.includes('Restore faces')).click())
  const dialog = window.document.querySelector('dialog')
  assert.match(dialog.textContent, /Restore faces\?/)
  assert.match(dialog.textContent, /return to Unassigned/)
  assert.match(dialog.textContent, /Previous assignments won’t be restored/)
  await act(async () => dialog.querySelector('form').requestSubmit())
  assert.deepEqual(writes, [{ type: 'restore', ids: [ignored.id] }])
  assert.ok(window.document.querySelector('dialog') === null)
})

test('Ignored always exposes Select all when its grid has faces', async () => {
  const { PeopleViewContent } = await vite.ssrLoadModule('/src/modules/ai/people/people-face-parts.tsx')
  const ignored = { ...face, ignored: true, suggestion: null }
  const data = {
    nav: { view: 'ignored', profileId: undefined, hidden: false },
    faces: { loading: false, error: false, faces: [ignored], total: 1, offset: 0, refresh() {} },
    derived: { chosenFaces: [] },
    selection: { selectedIds: new Set(), setSelectedIds() {}, clearSelection() {}, toggleFace() {} },
    viewer: { openPhoto() {} },
  }
  const html = renderToStaticMarkup(createElement(PeopleViewContent, {
    data, interactions: { changeFacesOffset() {}, openPerson() {} }, busy: false, controlsBusy: false, run: async () => true, onSelectFace() {},
  }))
  assert.match(html, /Select all/)
  assert.match(html, /Ignored faces/)
})

test('ignored compact selection bar exposes only Restore for selected faces', async () => {
  const { FaceSelectionBar } = await vite.ssrLoadModule('/src/modules/ai/people/people-face-parts.tsx')
  const { window, root } = dom()
  const ignored = { ...face, ignored: true, suggestion: null }
  const data = {
    nav: { view: 'ignored', frameMode: false },
    derived: { chosenFaces: [ignored] }, faces: { faces: [ignored] },
    selection: { selectedIds: new Set([ignored.id]), setSelectedIds() {}, clearSelection() {} },
  }
  await act(async () => root.render(createElement(FaceSelectionBar, {
    data, person: null, context: 'ignored', busy: false, controlsBusy: false, run: async () => true,
  })))
  const bar = window.document.querySelector('.folio-selection')
  assert.ok(bar.querySelector('input[type="checkbox"]').checked)
  assert.deepEqual([...bar.querySelectorAll('button')].map(button => button.textContent.trim()), ['Restore faces', 'Clear'])
  let selectedIds
  const unselectedData = { ...data, derived: { chosenFaces: [] }, selection: {
    ...data.selection, selectedIds: new Set(), setSelectedIds(value) { selectedIds = value },
  } }
  await act(async () => root.render(createElement(FaceSelectionBar, {
    data: unselectedData, person: null, context: 'ignored', busy: false, controlsBusy: false, run: async () => true,
  })))
  const selectAll = window.document.querySelector('.folio-selection input[type="checkbox"]')
  assert.ok(!selectAll.checked)
  await act(async () => selectAll.click())
  assert.deepEqual([...selectedIds], [ignored.id])
})

test('ignore confirms file and frame counts, uses destructive styling, and stays open after a failed write', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { window, root } = dom()
  const selected = [
    { ...face, id: 'face-a', fileId: 'file-a', frameCount: 3 },
    { ...face, id: 'face-b', fileId: 'file-b', suggestion: null, frameCount: 2 },
  ]
  const writes = []
  let attempt = 0
  const run = async action => { writes.push(action); attempt++; return attempt > 1 }
  await act(async () => root.render(createElement(FaceControls, { context: 'review', faces: selected, person: null, busy: false, run })))
  const ignore = [...window.document.querySelectorAll('button')].find(button => button.textContent.includes('Ignore faces'))
  await act(async () => ignore.click())
  let dialog = window.document.querySelector('dialog')
  assert.match(dialog.textContent, /2 faces selected across 2 files, including 5 sampled frames/)
  assert.match(dialog.textContent, /excluded from automatic grouping and matching/)
  const submit = dialog.querySelector('button[type="submit"]')
  assert.match(submit.className, /text-danger/)

  await act(async () => dialog.querySelector('form').requestSubmit())
  assert.ok(window.document.querySelector('dialog') !== null)
  assert.match(window.document.querySelector('[role="alert"]').textContent, /Couldn’t save this change/)
  await act(async () => window.document.querySelector('dialog form').requestSubmit())
  assert.deepEqual(writes, [
    { type: 'ignore', ids: ['face-a', 'face-b'] },
    { type: 'ignore', ids: ['face-a', 'face-b'] },
  ])
  assert.ok(window.document.querySelector('dialog') === null)
})

test('Resume matching affects only legacy dismissed faces in a mixed selection', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { window, root } = dom()
  const dismissed = { ...face, id: 'legacy-dismissed', skipped: true, suggestion: null }
  const fresh = { ...face, id: 'fresh', fileId: 'file-b', skipped: false, suggestion: null }
  const writes = []
  await act(async () => root.render(createElement(FaceControls, {
    context: 'unassigned', compact: true, faces: [dismissed, fresh], person: null, busy: false,
    run: async action => { writes.push(action); return true },
  })))
  const resume = [...window.document.querySelectorAll('button')].find(button => button.textContent.includes('Resume matching'))
  assert.ok(resume)
  await act(async () => resume.click())
  await act(async () => window.document.querySelector('dialog form').requestSubmit())
  assert.deepEqual(writes, [{ type: 'resume', ids: ['legacy-dismissed'] }])
})

test('person frame selection exposes Ignore without changing its current person controls', async () => {
  const { FaceSelectionBar } = await vite.ssrLoadModule('/src/modules/ai/people/people-face-parts.tsx')
  const { window, root } = dom()
  const assigned = { ...face, personId: person.id }
  const data = {
    nav: { frameMode: true }, derived: { chosenFaces: [assigned] }, faces: { faces: [assigned] },
    selection: { selectedIds: new Set([assigned.id]), setSelectedIds() {}, clearSelection() {} },
  }
  await act(async () => root.render(createElement(FaceSelectionBar, {
    data, person, busy: false, controlsBusy: false, run: async () => true,
  })))
  const labels = [...window.document.querySelectorAll('.folio-selection button')].map(button => button.textContent.trim())
  assert.ok(labels.includes('Ignore faces'))
  assert.ok(labels.includes('Confirm faces'))
  assert.ok(labels.includes('Reject faces'))
  assert.ok(labels.includes('Use as cover'))
})

test('Unassigned destination emits a true unassign action', async () => {
  const { buildDestinationAction } = await vite.ssrLoadModule('/src/modules/ai/people/face-actions.tsx')
  assert.deepEqual(buildDestinationAction({ choice: 'unassigned', ids: ['face-a', 'face-b'], target: null, newPerson: '' }), {
    type: 'unassign', ids: ['face-a', 'face-b'],
  })
})

test('choosing Unassigned from Split / move submits unassign instead of creating a person', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { peopleApi } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const { window, root } = dom()
  peopleApi.listPeople = async () => ({ items: [], total: 0, revision: 1 })
  const assigned = { ...face, personId: person.id }
  const writes = []
  await act(async () => root.render(createElement(FaceControls, {
    context: 'person', compact: true, faces: [assigned], person, busy: false,
    run: async action => { writes.push(action); return true },
  })))
  await act(async () => [...window.document.querySelectorAll('button')].find(button => button.textContent.includes('Split / move')).click())
  const unassigned = [...window.document.querySelectorAll('dialog input[type="radio"]')]
    .find(input => input.closest('label').textContent.includes('Unassigned'))
  assert.ok(unassigned)
  await act(async () => unassigned.click())
  await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  assert.deepEqual(writes, [{ type: 'unassign', ids: [assigned.id] }])
})

test('mixed profile selection stays blocked and the ignored thumbnail uses its protected route', async () => {
  const { FaceControls } = await vite.ssrLoadModule('/src/modules/ai/people/controls.tsx')
  const { faceThumbnailPath } = await vite.ssrLoadModule('/src/modules/ai/people/api.ts')
  const viewerSource = await readFile(fileURLToPath(new URL('../../src/modules/ai/people/people-viewer-parts.tsx', import.meta.url)), 'utf8')
  const markup = renderToStaticMarkup(createElement(FaceControls, {
    context: 'ignored', faces: [{ ...face, ignored: true }, { ...face, id: 'other', profileId: 'model-b', ignored: true }],
    person: null, busy: false, run: async () => true,
  }))
  assert.match(markup, /Select faces from one model/)
  assert.doesNotMatch(markup, /<button/)
  assert.equal(faceThumbnailPath({ id: 'face/a', ignored: true }), '/system/ai/people/faces/face%2Fa/thumbnail?ignored=1')
  assert.match(viewerSource, /<Thumbnail id=\{face\.id\} alt="" ignored=\{face\.ignored === true\}/)
})
