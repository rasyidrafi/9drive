import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { act, createElement } from 'react'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('open surfaces share checks, ignore navigation races, and retry errors', async () => {
  const dom = new JSDOM('<main></main>', { url: 'http://localhost' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.localStorage = dom.window.localStorage
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const originalFetch = globalThis.fetch
  const requests = []
  globalThis.fetch = (url, options) => new Promise(resolve => requests.push({ url, options, resolve }))
  const vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } }, server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { useFileAvailability, FileAvailabilityState } = await vite.ssrLoadModule('/src/components/drive/file-availability.tsx')
  const { createRoot } = await import('react-dom/client')
  const root = createRoot(document.querySelector('main'))
  function Surface({ id }) {
    const { status, retry } = useFileAvailability(id)
    return createElement('button', { onClick: retry }, status)
  }
  const render = (id, count = 1) => act(async () => root.render(createElement('div', null, ...Array.from({ length: count }, (_, index) => createElement(Surface, { key: index, id })))))
  try {
    await render('a', 2)
    assert.equal(requests.length, 1)
    assert.ok(requests[0].url.endsWith('/files/a/availability'))
    await render('b', 2)
    assert.equal(requests.length, 2)
    assert.equal(requests[0].options.signal.aborted, true)
    await act(async () => { requests[0].resolve(Response.json({ available: true })); requests[1].resolve(Response.json({ available: false })) })
    assert.equal(document.querySelector('main').textContent, 'missingmissing')
    await act(async () => document.querySelector('button').click())
    assert.equal(requests.length, 3)
    await act(async () => requests[2].resolve(new Response('', { status: 503 })))
    assert.equal(document.querySelector('main').textContent, 'errormissing')
    await act(async () => document.querySelector('button').click())
    await act(async () => requests[3].resolve(Response.json({ available: true })))
    assert.equal(document.querySelector('main').textContent, 'availablemissing')
    await render(undefined)
    assert.equal(document.querySelector('main').textContent, 'missing')
    await render('')
    assert.equal(document.querySelector('main').textContent, 'missing')
    assert.equal(requests.length, 4)
    await render('gone')
    await act(async () => requests[4].resolve(Response.json({ code: 'FILE_NOT_FOUND' }, { status: 404 })))
    assert.equal(document.querySelector('main').textContent, 'missing')
    await render('again')
    await act(async () => requests[5].resolve(Response.json({ available: true })))
    await render('waiting')
    await render('again')
    assert.equal(document.querySelector('main').textContent, 'loading')
    assert.equal(requests[6].options.signal.aborted, true)
    await act(async () => requests[7].resolve(Response.json({ available: false })))
    assert.equal(document.querySelector('main').textContent, 'missing')
    let retried = false
    await act(async () => root.render(createElement(FileAvailabilityState, { status: 'missing', retry: () => { retried = true } })))
    await act(async () => document.querySelector('button').click())
    assert.equal(retried, true)
  } finally {
    await act(async () => root.unmount())
    await vite.close()
    globalThis.fetch = originalFetch
    dom.window.close()
    delete globalThis.window
    delete globalThis.document
    delete globalThis.localStorage
    delete globalThis.IS_REACT_ACT_ENVIRONMENT
  }
})
