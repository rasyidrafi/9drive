import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let dom, vite, createRoot
let previousGlobals

beforeAll(async () => {
  dom = new JSDOM('<div id="root"></div>')
  previousGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})

afterAll(async () => {
  await vite?.close()
  dom?.window.close()
  Object.assign(globalThis, previousGlobals)
})

function mount() {
  const host = dom.window.document.createElement('div')
  dom.window.document.body.append(host)
  const root = createRoot(host)
  onTestFinished(async () => {
    await act(async () => root.unmount())
    host.remove()
  })
  return { host, root }
}

test('four assignment choices stay in one equal-width row and report the selected value', async () => {
  const { AssignmentChoiceRow } = await vite.ssrLoadModule('/src/modules/ai/people/assignment-choice-row.tsx')
  const { host, root } = mount()
  const options = [
    ['unassigned', 'Unassigned'],
    ['existing', 'Existing person'],
    ['new', 'Create a new person'],
    ['ignore', 'Ignore this face from automatic grouping'],
  ]
  const changes = []
  await act(async () => root.render(createElement(AssignmentChoiceRow, {
    legend: 'Destination', options, value: 'unassigned', onChange: value => changes.push(value),
  })))

  const group = host.querySelector('fieldset')
  const row = group.querySelector(':scope > div')
  const cells = [...row.querySelectorAll(':scope > label')]
  const radios = [...row.querySelectorAll('input[type="radio"]')]
  assert.equal(group.querySelector('legend').textContent, 'Destination')
  assert.equal(row.style.gridTemplateColumns, 'repeat(4, minmax(0, 1fr))')
  assert.equal(cells.length, 4)
  assert.ok(cells.every(cell => cell.parentElement === row && cell.classList.contains('min-w-0')))
  assert.ok(cells.every(cell => cell.querySelector('span').classList.contains('break-words')))
  assert.deepEqual(radios.map(radio => radio.labels[0].textContent.trim()), options.map(([, label]) => label))
  assert.ok(radios.every(radio => radio.name === radios[0].name))
  assert.equal(radios.filter(radio => radio.checked).length, 1)

  await act(async () => radios[3].click())
  assert.deepEqual(changes, ['ignore'])
})

test('three choices retain equal columns and a hidden legend remains available to assistive technology', async () => {
  const { AssignmentChoiceRow } = await vite.ssrLoadModule('/src/modules/ai/people/assignment-choice-row.tsx')
  const { host, root } = mount()
  const options = [['new', 'Create a separate person'], ['existing', 'Link to an existing person'], ['detached', 'Link to a saved name without an album']]
  await act(async () => root.render(createElement(AssignmentChoiceRow, {
    legend: 'How to name this model group', options, value: null, onChange() {}, hideLegend: true,
  })))

  const fieldset = host.querySelector('fieldset')
  const row = fieldset.querySelector(':scope > div')
  assert.equal(row.style.gridTemplateColumns, 'repeat(3, minmax(0, 1fr))')
  assert.equal(row.querySelectorAll(':scope > label').length, 3)
  assert.equal(fieldset.querySelector('legend').textContent, 'How to name this model group')
  assert.ok(fieldset.querySelector('legend').classList.contains('sr-only'))
  assert.equal([...row.querySelectorAll('input[type="radio"]')].filter(radio => radio.checked).length, 0)
})

test('Name group keeps its three identity choices and excludes face-only Ignore', async () => {
  const { PersonAction } = await vite.ssrLoadModule('/src/modules/ai/people/person-dialogs.tsx')
  const html = renderToStaticMarkup(createElement(PersonAction, {
    person: { id: 'group-a', name: null, kind: 'cluster', identityId: null, profileIds: ['model-a'], clusterIds: ['group-a'],
      provisional: false, hidden: false, coverId: null, manualCover: false, photoCount: 1 },
    revision: null, mode: 'rename', run: async () => true, busy: false, onClose() {},
  }))

  assert.equal((html.match(/type="radio"/g) ?? []).length, 3)
  for (const label of ['Create a separate person', 'Link to an existing person', 'Link to a saved name without an album']) {
    assert.ok(html.includes(label), label)
  }
  assert.match(html, /How to name this model group/)
  assert.doesNotMatch(html, />Ignore</)
})
