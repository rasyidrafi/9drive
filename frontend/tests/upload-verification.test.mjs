import assert from 'node:assert/strict'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, act, createElement, createRoot, useUploadVerification
beforeAll(async () => {
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test/', pretendToBeVisual: true })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true })
  ;({ act, createElement } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ useUploadVerification } = await vite.ssrLoadModule('/src/modules/files/use-upload-verification.ts'))
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

function listing() {
  const original = { setTimeout, clearTimeout, fetch }
  const root = createRoot(document.createElement('div'))
  const timers = new Map()
  let rows
  function Files({ files }) {
    rows = useUploadVerification(files)
    return null
  }
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay < 3000) return original.setTimeout(callback, delay, ...args)
    timers.set(callback, delay)
    return callback
  }
  globalThis.clearTimeout = timer => { if (!timers.delete(timer)) original.clearTimeout(timer) }
  onTestFinished(async () => {
    try { await act(async () => root.unmount()) }
    finally { Object.assign(globalThis, original) }
  })
  return {
    render: files => act(async () => root.render(createElement(Files, { files }))),
    rows: () => rows,
    timers,
    async tick(delay) {
      assert.equal(timers.size, 1)
      const [fn, interval] = timers.entries().next().value
      assert.equal(interval, delay)
      timers.delete(fn)
      await act(fn)
    },
  }
}

const pending = id => ({ id, name: 'untitled', verificationPending: true, mimeType: 'application/octet-stream', kind: 'doc' })
const result = id => ({ id, mimeType: 'video/mp4', thumbnailVersion: 'checked' })

test('verification merges identified media and quarantine status only for finished uploads', async () => {
  const view = listing()
  const files = [pending('a'), pending('b'), { id: 'other' }]
  const requests = []
  globalThis.fetch = async (url, options) => {
    requests.push([new URL(url).pathname, options.method, JSON.parse(options.body).fileIds])
    return Response.json({ files: requests.length === 1 ? [] : requests.length === 2 ? [result('a')]
      : [{ ...result('b'), integrityError: 'UPLOAD_DIGEST_MISMATCH' }] })
  }
  await view.render(files)
  await view.tick(3000)
  await view.tick(6000)
  assert.deepEqual(view.rows()[0], { ...files[0], ...result('a'), kind: 'video', verificationPending: false, integrityError: undefined })
  assert.ok(view.rows()[1] === files[1])
  await view.tick(3000)
  assert.equal(view.rows()[1].integrityError, 'UPLOAD_DIGEST_MISMATCH')
  assert.ok(view.rows()[2] === files[2])
  assert.equal(view.timers.size, 0)
  assert.deepEqual(requests, [['a', 'b'], ['a', 'b'], ['b']].map(ids => ['/files/batch/verification', 'POST', ids]))
})

test('verification rotates bounded batches and discards responses after navigation', async () => {
  const view = listing()
  const files = Array.from({ length: 102 }, (_, i) => pending(String(i)))
  const requests = []
  const response = Promise.withResolvers()
  globalThis.fetch = async (_url, options) => {
    requests.push({ ids: JSON.parse(options.body).fileIds, signal: options.signal })
    if (requests.length === 1) throw new Error('offline')
    return response.promise
  }
  await view.render(files)
  await view.tick(3000)
  assert.equal(requests[0].ids.length, 100)
  const [fn, delay] = view.timers.entries().next().value
  assert.equal(delay, 60000)
  view.timers.delete(fn)
  const inFlight = fn()
  assert.deepEqual(requests[1].ids.slice(0, 2), ['100', '101'])
  const replacement = pending('100')
  await view.render([replacement])
  assert.equal(requests[1].signal.aborted, true)
  response.resolve(Response.json({ files: [result('100')] }))
  await act(async () => inFlight)
  assert.ok(view.rows()[0] === replacement)
  await view.render([])
  assert.equal(view.timers.size, 0)
})
