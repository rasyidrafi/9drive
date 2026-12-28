import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
let dom, vite, act, h, createRoot, TrashPage

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test/trash' })
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event, localStorage: dom.window.localStorage,
    requestAnimationFrame: callback => setTimeout(callback, 0), IS_REACT_ACT_ENVIRONMENT: true,
  })
  ;({ createElement: h, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, envFile: false,
    plugins: [{
      name: 'mock-trash-api', enforce: 'pre',
      resolveId(id) { if (id === `${src}/lib/api`) return '\0trash-api' },
      load(id) {
        if (id === '\0trash-api') return `
          export { formatBytes, formatDate } from '/src/lib/api.ts'
          export const apiFetch = async () => ({ files: [{ id: 'one', name: 'Example.pdf', mimeType: 'application/pdf', sizeBytes: '1000', provider: 's3', deletedAt: '2026-01-01T00:00:00Z', connectedAccount: null }] })
        `
      },
    }],
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ TrashPage } = await vite.ssrLoadModule('/src/pages/TrashPage.tsx'))
})

afterAll(async () => { await vite?.close(); dom?.window.close() })

test('Trash matches the file selection toolbar and keeps sorting in the heading', async () => {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  try {
    await act(async () => root.render(h(TrashPage)))
    assert.equal(container.querySelector('h1')?.textContent, 'Trash')
    assert.ok(container.querySelector('.folio-hero p') === null)
    const heading = container.querySelector('#trash-files-heading')?.closest('.folio-section')
    const tools = heading?.querySelector('.folio-tools')
    assert.ok(tools?.querySelector('[aria-label="Sort deleted files"]'))
    const selection = container.querySelector('.folio-selection')
    const list = container.querySelector('.folio-trash-list')
    assert.ok(list)
    assert.ok(list.querySelector('.folio-trash-row .folio-resource-icon'))
    assert.ok(!list.querySelector('img'))
    const selectAll = selection?.querySelector('input[type="checkbox"]')
    assert.ok(selectAll)
    assert.equal(selection.querySelector('label')?.textContent.trim(), 'Select all')
    assert.ok(!selection.textContent.includes('selected'))
    await act(async () => selectAll.click())
    assert.equal(selectAll.checked, true)
    assert.ok(list.querySelector('.folio-trash-row.is-selected'))
    assert.match(selection.textContent, /1 selected/)
    assert.match(selection.textContent, /Restore/)
    assert.match(selection.textContent, /Delete permanently/)
    const clear = [...selection.querySelectorAll('button')].find(button => button.textContent.trim() === 'Clear')
    assert.ok(clear)
    await act(async () => clear.click())
    assert.equal(selectAll.checked, false)
    assert.ok(!selection.textContent.includes('selected'))
  } finally {
    await act(async () => root.unmount())
    container.remove()
  }
})
