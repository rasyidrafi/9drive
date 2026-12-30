import assert from 'node:assert/strict'
import { afterEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

async function mountCompression() {
  process.env.NODE_ENV = 'development'
  const src = fileURLToPath(new URL('../src', import.meta.url))
  const dom = new JSDOM('<div id="root"></div>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const calls = []
  const queued = []
  let closed = 0
  spyOn(globalThis, 'fetch').mockImplementation(() => assert.fail('requests must use mocked apiFetch'))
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
  onTestFinished(async () => {
    await act(async () => root.unmount())
    await vite.close()
    dom.window.close()
    delete globalThis.compressionConfirmationFetch
  })
  const button = (label) => {
    const node = [...container.querySelectorAll('button')].find((item) => item.textContent.trim() === label)
    assert.ok(node, `expected ${label} button`)
    return node
  }
  const render = (Component, props, ...children) => act(async () => root.render(createElement(Component, props, ...children)))
  const load = (component) => vite.ssrLoadModule(`/src/components/drive/${component}.tsx`)
  return { act, createElement, container, calls, queued, button, render, load,
    close: () => { closed += 1 }, closed: () => closed }
}

const policy = (mode) => ({ policy: { mode, automatic: false, imageMiB: 10, videoMiB: 100 } })

test('compression re-confirms mode after failure and ignores an abandoned policy request', async () => {
  const view = await mountCompression()
  const { act, button, calls, container, queued } = view
  const { CompressionDialog } = await view.load('CompressionDialog')
  const render = (target) => view.render(CompressionDialog, {
    target, onClose: view.close, onQueued: (...args) => queued.push(args),
  })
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
  assert.equal(view.closed(), 0)

  await act(async () => calls[2].reject(new Error('Compression settings changed')))
  assert.match(container.textContent, /Compression settings changed/)
  assert.equal(button('Queue compression').disabled, true)
  assert.equal(calls[3].path, '/compression')
  await act(async () => calls[3].resolve(policy('replace')))
  assert.match(container.textContent, /original is then deleted/)
  await act(async () => button('Queue compression').click())
  assert.deepEqual(JSON.parse(calls[4].options.body), { fileIds: ['one', 'two'], folderIds: [], expectedMode: 'replace' })
  await act(async () => calls[4].resolve({ queued: 1, skipped: 1 }))
  assert.deepEqual(queued, [[{ queued: 1, skipped: 1 }, target]])
})

test('media shortcuts confirm only the current file and report the queue result', async () => {
  const { act, button, calls, container, createElement, load, render } = await mountCompression()
  const { MediaCompression, CompressShortcut, CompressDetailsAction } = await load('MediaCompression')
  const preview = (file) => render(MediaCompression, { file },
    createElement(CompressShortcut), createElement(CompressDetailsAction, { mimeType: file.mimeType }),
  )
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

afterEach(() => mock.restore())

test('a manual folder override belongs only to that request', async () => {
  const { act, button, calls, container, load, render } = await mountCompression()
  const { CompressionDialog } = await load('CompressionDialog')
  await render(CompressionDialog, { target: { kind: 'folder', name: 'Night', folderIds: ['folder'] }, onClose() {}, onQueued() {} })
  const profiles = [{ id: 'default', title: 'Balance', description: 'Fast' }, { id: 'efficient', title: 'Efficient', description: 'Small' }]
  await act(async () => calls[0].resolve({ ...policy('review'), workers: [{ id: 'worker', name: 'Worker', tasks: ['video.compress'], online: true, profiles }] }))
  assert.equal(container.querySelectorAll('select').length, 1)
  assert.equal(container.querySelector('details').open, false)
  assert.match(container.querySelector('summary').textContent, /Compression details/)
  for (const [index, value] of ['worker', 'efficient'].entries()) {
    const select = container.querySelectorAll('select')[index]
    assert.ok(select)
    await act(async () => { select.value = value; select.dispatchEvent(new window.Event('change', { bubbles: true })) })
  }
  await act(async () => button('Queue for review').click())
  assert.deepEqual(JSON.parse(calls[1].options.body), { fileIds: [], folderIds: ['folder'], expectedMode: 'review', override: { workerId: 'worker', profileId: 'efficient' } })
  await act(async () => calls[1].resolve({ queued: 1, skipped: 0 }))
})
