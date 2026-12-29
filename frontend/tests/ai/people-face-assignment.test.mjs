import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement, useState } from 'react'
import { createServer } from 'vite'

let vite, createRoot
const originalGlobals = {}

async function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.getElementById('root'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, originalGlobals)
    window.close()
  })
  return { window, root }
}

beforeAll(async () => {
  originalGlobals.window = globalThis.window
  originalGlobals.document = globalThis.document
  originalGlobals.IS_REACT_ACT_ENVIRONMENT = globalThis.IS_REACT_ACT_ENVIRONMENT
  const { window } = new JSDOM()
  Object.assign(globalThis, { window, document: window.document })
  try { ({ createRoot } = await import('react-dom/client')) }
  finally { window.close(); Object.assign(globalThis, originalGlobals) }
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
afterAll(() => vite?.close())

test('unassigned faces omit Unassigned and require submit before opening the ignore confirmation', async () => {
  const { FaceAssignmentDialog } = await vite.ssrLoadModule('/src/modules/ai/people/face-assignment-dialog.tsx')
  const { Dialog } = await vite.ssrLoadModule('/src/components/ui/dialog.tsx')
  const { window, root } = await setupDom()
  const writes = []
  let ignoreRequests = 0
  function Flow() {
    const [confirming, setConfirming] = useState(false)
    if (confirming) return createElement(Dialog, { open: true, title: 'Ignore faces?', onClose() {} },
      createElement('button', { type: 'button' }, 'Ignore faces'))
    return createElement(FaceAssignmentDialog, {
      ids: ['face-a'], assigned: [false], profileId: 'profile-a', description: '1 face selected.', busy: false,
      onClose() {}, onIgnore() { ignoreRequests++; setConfirming(true) }, onSubmit: async action => { writes.push(action); return true },
    })
  }
  await act(async () => root.render(createElement(Flow)))
  const labels = [...window.document.querySelectorAll('dialog form > fieldset > fieldset label')].map(label => label.textContent.trim())
  assert.deepEqual(labels, ['Existing person', 'New person', 'Ignore'])
  const ignore = [...window.document.querySelectorAll('dialog input[type="radio"]')]
    .find(input => input.closest('label').textContent.trim() === 'Ignore')
  assert.ok(ignore)
  await act(async () => ignore.click())
  assert.equal(ignoreRequests, 0)
  assert.deepEqual(writes, [])
  await act(async () => window.document.querySelector('dialog button[type="submit"]').click())
  assert.equal(ignoreRequests, 1)
  assert.equal(window.document.querySelectorAll('dialog').length, 1)
  assert.equal(window.document.querySelector('dialog h2').textContent, 'Ignore faces?')
  assert.deepEqual(writes, [])
})

test('assigned faces can unassign and a failed assignment stays open for retry', async () => {
  const { FaceAssignmentDialog } = await vite.ssrLoadModule('/src/modules/ai/people/face-assignment-dialog.tsx')
  const { window, root } = await setupDom()
  const writes = []
  let attempts = 0
  function Flow() {
    const [open, setOpen] = useState(true)
    if (!open) return null
    return createElement(FaceAssignmentDialog, {
      ids: ['face-a'], assigned: [true], profileId: 'profile-a', description: '1 face selected.', busy: false,
      initialChoice: 'unassigned', onClose() { setOpen(false) }, onIgnore() {}, onSubmit: async action => {
        writes.push(action)
        attempts++
        return attempts > 1
      },
    })
  }
  await act(async () => root.render(createElement(Flow)))
  const labels = [...window.document.querySelectorAll('dialog form > fieldset > fieldset label')].map(label => label.textContent.trim())
  assert.deepEqual(labels, ['Unassigned', 'Existing person', 'New person', 'Ignore'])
  const submit = () => window.document.querySelector('dialog button[type="submit"]')
  assert.equal(submit().textContent.trim(), 'Unassign faces')
  await act(async () => submit().click())
  assert.match(window.document.querySelector('[role="alert"]').textContent, /Couldn’t save this change/)
  assert.ok(window.document.querySelector('dialog'))
  await act(async () => submit().click())
  assert.ok(window.document.querySelector('dialog') === null)
  assert.deepEqual(writes, [
    { type: 'unassign', ids: ['face-a'] },
    { type: 'unassign', ids: ['face-a'] },
  ])
})
