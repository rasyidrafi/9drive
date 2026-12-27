import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('the move shortcut only calls the committed file browser and detaches on unmount', async () => {
  process.env.NODE_ENV = 'development'
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    document: dom.window.document, window: dom.window, localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  onTestFinished(async () => { await vite.close(); dom.window.close() })
  const { act, createElement, startTransition, StrictMode, Suspense } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useMoveShortcut } = await vite.ssrLoadModule('/src/modules/files/actions.ts')
  const root = createRoot(document.getElementById('root'))
  const calls = []
  const pending = new Promise(() => {})
  let attempted = false
  function Browser({ view }) {
    useMoveShortcut(target => calls.push({ view, target }))
    if (view === 'pending') {
      attempted = true
      throw pending
    }
    return view
  }
  const render = view => root.render(createElement(StrictMode, null,
    createElement(Suspense, { fallback: 'loading' }, createElement(Browser, { view }))))
  const move = detail => window.dispatchEvent(new window.CustomEvent('9drive:open-move-modal', { detail }))
  const file = { id: 'abc', name: 'Report.pdf' }
  const target = { ids: ['abc'], name: file.name }
  await act(async () => render('drive'))
  move(null)
  move({ id: '' })
  move({ id: 4 })
  await act(async () => startTransition(() => render('pending')))
  assert.equal(attempted, true)
  assert.equal(document.body.textContent, 'drive')
  move(file)
  await act(async () => render('starred'))
  move(file)
  await act(async () => root.unmount())
  move(file)
  assert.deepEqual(calls, [{ view: 'drive', target }, { view: 'starred', target }])
})
