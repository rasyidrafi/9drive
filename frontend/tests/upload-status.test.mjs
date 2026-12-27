import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
const contextId = `${src}/context/UploadContext.tsx`
let dom, vite, act, createElement, createRoot, UploadStatus, setUpload

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test', pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window) })
  ;({ default: { act, createElement } } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'upload-status-test-boundaries',
      load(id) {
        if (id === contextId) return `
          let upload
          export function setUpload(value) { upload = value }
          export function useUpload() { return upload }
        `
        if (id === `${src}/lib/upload-checkpoints.ts`) return `
          export const CHECKPOINTS_CHANGED = 'checkpoints-changed'
          export const getUploadOwner = () => 'test-owner'
          export const pruneUploadCheckpoints = () => {}
        `
      },
    }],
  })
  ;({ setUpload } = await vite.ssrLoadModule(contextId))
  ;({ UploadStatus } = await vite.ssrLoadModule('/src/layouts/UploadStatus.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

const file = overrides => ({ name: 'clip.mp4', size: 1000, status: 'uploading', percent: 0, canCancel: true, ...overrides })

async function mount(files) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const frames = []
  const calls = []
  const noRequests = spyOn(globalThis, 'fetch').mockImplementation(async () => { throw new Error('Unexpected request') })
  const animationFrames = spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback))
  onTestFinished(async () => {
    try {
      await act(async () => root.unmount())
      assert.equal(noRequests.mock.calls.length, 0)
    } finally {
      container.remove()
      animationFrames.mockRestore()
      noRequests.mockRestore()
    }
  })
  const context = {
    getSavedUploadCount: () => 0,
    cancelUpload: async index => calls.push(['cancel', index]),
    retryFailedUpload: async index => calls.push(['retry', index]),
    cancelAllUploads: async () => calls.push(['cancel all']),
  }
  const render = (nextFiles, overrides) => act(async () => {
    setUpload({ ...context, uploadProgress: { open: true, status: 'uploading', percent: 0, files: nextFiles, ...overrides } })
    root.render(createElement(UploadStatus))
  })
  const findButton = label => [...container.querySelectorAll('button')].find(node =>
    (node.getAttribute('aria-label') ?? node.textContent.trim()) === label)
  const click = async label => {
    const button = findButton(label)
    assert.ok(button, `Missing button: ${label}`)
    await act(async () => { button.focus(); button.click() })
    frames.splice(0).forEach(callback => callback(0))
  }
  await render(files)
  return { container, calls, render, findButton, click, frames }
}

test('failure and completion transitions announce exactly once across progress updates', async () => {
  const active = file({ name: 'active.mp4' })
  const failing = file()
  const { container, render } = await mount([active, failing])
  const region = container.querySelector('[role="status"]')
  assert.ok(region)
  assert.equal(region.textContent, '')
  const announcements = []
  const record = mutations => {
    for (const mutation of mutations) {
      const nodes = mutation.type === 'characterData' ? [mutation.target] : mutation.addedNodes
      for (const node of nodes) if (node.textContent.trim()) announcements.push(node.textContent.trim())
    }
  }
  const observer = new dom.window.MutationObserver(record)
  observer.observe(region, { childList: true, subtree: true, characterData: true })
  onTestFinished(() => observer.disconnect())
  const update = async (files, overrides) => {
    await render(files, overrides)
    assert.ok(container.querySelector('[role="status"]') === region, 'Progress must not remount the live region')
  }
  const failed = { ...failing, status: 'error' }
  await update([{ ...active, percent: 10 }, failing])
  await update([active, failed])
  await update([{ ...active, percent: 80 }, { ...failed }])
  const done = { ...active, status: 'done', percent: 100, canCancel: false }
  await update([done, failed], { status: 'partial', percent: 100 })
  await update([{ ...done }, { ...failed }], { status: 'partial', percent: 100 })
  assert.deepEqual(announcements, [
    'clip.mp4 failed to upload.',
    'Uploads finished. 1 of 2 uploaded, 1 failed.',
  ])
})

test('identical names and sizes retain independent row actions and row focus during updates', async () => {
  const active = file()
  const failed = file({ status: 'error' })
  const queued = file({ status: 'preparing', queued: true })
  const { container, render, click, calls } = await mount([active, failed, queued])
  const rows = [...container.querySelectorAll('[tabindex="-1"]')]
  assert.equal(rows.length, 3)
  await click('Retry clip.mp4')
  assert.ok(document.activeElement === rows[1])
  await render([{ ...active, percent: 50 }, failed, queued])
  assert.ok(document.activeElement === rows[1])
  await click('Remove clip.mp4 from queue')
  assert.ok(document.activeElement === rows[2])
  await click('Cancel clip.mp4')
  assert.ok(document.activeElement === rows[0])
  assert.deepEqual(calls, [['retry', 1], ['cancel', 2], ['cancel', 0]])
})

test('bulk cancellation starts on the safe action, Escape restores focus, and only confirmation cancels', async () => {
  const { container, click, calls, findButton, frames } = await mount([file(), file()])
  const trigger = 'Cancel all remaining uploads'
  const dialog = () => container.querySelector('[role="alertdialog"][open]')
  await click(trigger)
  assert.match(dialog()?.textContent ?? '', /Completed uploads are kept\. 2 remaining files will be canceled\./)
  assert.ok(document.activeElement === findButton('Keep uploading'))
  const escape = new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
  await act(async () => document.activeElement.dispatchEvent(escape))
  frames.splice(0).forEach(callback => callback(0))
  assert.equal(escape.defaultPrevented, true)
  assert.ok(dialog() === null)
  assert.ok(document.activeElement === findButton(trigger))
  assert.deepEqual(calls, [])

  await click(trigger)
  await click('Cancel 2 remaining uploads')
  assert.ok(dialog() === null)
  assert.ok(document.activeElement === findButton('Minimize upload status'))
  assert.deepEqual(calls, [['cancel all']])
})

test('bulk confirmation closes when no files are cancellable and does not reopen on its own', async () => {
  const files = [file(), file()]
  const { container, click, calls, findButton, render } = await mount(files)
  const trigger = 'Cancel all remaining uploads'
  const dialog = () => container.querySelector('[role="alertdialog"]')
  await click(trigger)
  assert.ok(dialog())
  await render(files.map(entry => ({ ...entry, status: 'cancel_pending' })))
  assert.ok(dialog() === null)
  assert.equal(findButton(trigger), undefined)
  await render(files)
  assert.ok(findButton(trigger))
  assert.ok(dialog() === null)
  assert.deepEqual(calls, [])
})

test('preparing and queued bytes count toward ETA while retrying contributes remaining bytes and speed', async () => {
  const preparing = file({ status: 'preparing', size: 3000, bytesPerSecond: 900 })
  const queued = file({ status: 'preparing', queued: true, size: 2000 })
  const retrying = file({ status: 'retrying', size: 4000, percent: 50, bytesPerSecond: 200 })
  const done = file({ status: 'done', percent: 100, canCancel: false })
  const { container, render } = await mount([preparing, queued])
  const progressValue = () => container.querySelector('[role="progressbar"]').getAttribute('aria-valuenow')
  assert.equal(progressValue(), null)
  assert.match(container.textContent, /0 of 2 uploaded/)
  assert.match(container.textContent, /Preparing….*Queued/)
  assert.doesNotMatch(container.textContent, /\/s| left/)

  await render([preparing, queued, retrying, done], { percent: 30 })
  assert.equal(progressValue(), '30')
  assert.match(container.textContent, /1 of 4 uploaded/)
  assert.match(container.textContent, /Retrying… 50%/)
  assert.match(container.textContent, /200 B\/s · ~35s left/)
})
