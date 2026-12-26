import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('compression re-confirms mode after failure and ignores an abandoned policy request', async (context) => {
  process.env.NODE_ENV = 'development'
  const src = fileURLToPath(new URL('../src', import.meta.url))
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const calls = []
  const queued = []
  let closed = 0
  context.mock.method(globalThis, 'fetch', () => assert.fail('requests must use mocked apiFetch'))
  globalThis.compressionConfirmationFetch = (path, options) => new Promise((resolve, reject) => {
    calls.push({ path, options, resolve, reject })
  })
  const vite = await createServer({
    configFile: false, envFile: false,
    plugins: [{
      name: 'mock-confirmation-api', enforce: 'pre',
      resolveId(id) { if (id === `${src}/lib/api`) return '\0confirmation-api' },
      load(id) {
        if (id === '\0confirmation-api') return 'export const apiFetch = globalThis.compressionConfirmationFetch'
      },
    }],
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const container = document.getElementById('root')
  const root = createRoot(container)
  context.after(async () => {
    await act(async () => root.unmount())
    await vite.close()
    dom.window.close()
    delete globalThis.compressionConfirmationFetch
  })
  const { CompressionDialog } = await vite.ssrLoadModule('/src/components/drive/CompressionDialog.tsx')
  const button = (label) => {
    const node = [...container.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
    assert.ok(node, `expected ${label} button`)
    return node
  }
  const render = (target) => act(async () => root.render(createElement(CompressionDialog, {
    target, onClose: () => { closed += 1 }, onQueued: (...args) => queued.push(args),
  })))
  const policy = (mode) => ({ policy: { mode, automatic: false, imageMiB: 10, videoMiB: 100 } })
  const target = { kind: 'files', fileIds: ['one', 'one', 'two'] }
  await render({ kind: 'folder', name: 'Old folder', folderIds: ['old'] })
  await render(target)
  assert.equal(calls[0].options.signal.aborted, true)
  await act(async () => calls[0].resolve(policy('replace')))
  assert.equal(button('Queue compression').disabled, true)
  assert.match(container.textContent, /2 selected files/)
  assert.equal(calls[1].path, '/compression')
  assert.equal(calls[1].options.cache, 'no-store')
  await act(async () => calls[1].resolve(policy('review')))
  await act(async () => button('Queue for review').click())
  assert.equal(calls[2].path, '/compression/jobs')
  assert.equal(calls[2].options.method, 'POST')
  assert.deepEqual(JSON.parse(calls[2].options.body), { fileIds: ['one', 'two'], folderIds: [], expectedMode: 'review' })
  assert.equal(button('Cancel').disabled, true)
  await act(async () => container.querySelector('dialog').dispatchEvent(new window.Event('cancel', { cancelable: true })))
  assert.equal(closed, 0)

  await act(async () => calls[2].reject(new Error('Compression settings changed')))
  assert.match(container.textContent, /Compression settings changed/)
  assert.equal(button('Queue compression').disabled, true)
  assert.equal(calls[3].path, '/compression')
  await act(async () => calls[3].resolve(policy('replace')))
  assert.match(container.textContent, /permanently deleted/)
  await act(async () => button('Queue automatic replacement').click())
  assert.deepEqual(JSON.parse(calls[4].options.body), { fileIds: ['one', 'two'], folderIds: [], expectedMode: 'replace' })
  await act(async () => calls[4].resolve({ queued: 1, skipped: 1 }))
  assert.deepEqual(queued, [[{ queued: 1, skipped: 1 }, target]])

  await context.test('media shortcuts confirm only the current file and report the queue result', async () => {
    const { MediaCompression, CompressShortcut, CompressDetailsAction } =
      await vite.ssrLoadModule('/src/components/drive/MediaCompression.tsx')
    const preview = (file) => act(async () => root.render(createElement(MediaCompression, { file },
      createElement(CompressShortcut), createElement(CompressDetailsAction, { mimeType: file.mimeType }),
    )))
    await preview({ id: 'doc', name: 'doc.pdf', mimeType: 'application/pdf' })
    assert.equal(container.querySelectorAll('button').length, 0)
    await preview({ id: 'pic', name: 'pic.jpg', mimeType: 'image/jpeg' })
    assert.ok(button('Compress image'))
    await act(async () => container.querySelector('[aria-label="Compress media"]').click())
    assert.match(container.textContent, /pic.jpg/)
    await act(async () => button('Cancel').click())
    assert.equal(calls.at(-1).options.signal.aborted, true)
    await preview({ id: 'clip', name: 'clip.mp4', mimeType: 'video/mp4' })
    await act(async () => button('Compress video').click())
    await act(async () => calls.at(-1).resolve(policy('review')))
    await act(async () => button('Queue for review').click())
    assert.deepEqual(JSON.parse(calls.at(-1).options.body).fileIds, ['clip'])
    await act(async () => calls.at(-1).resolve({ queued: 1, skipped: 0 }))
    assert.equal(container.querySelectorAll('dialog').length, 0)
    assert.match(container.textContent, /1 file queued for compression/)
  })
})
