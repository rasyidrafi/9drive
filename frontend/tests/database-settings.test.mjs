import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, act, createElement, createRoot, DatabaseSettings, container, root

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ DatabaseSettings } = await vite.ssrLoadModule('/src/modules/settings/administration-database.tsx'))
})

afterAll(async () => {
  await act(async () => root?.unmount())
  container?.remove()
  await vite?.close()
  dom?.window.close()
})

const button = (label) => [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === label)

test('database backup and restore use compact rows with a button-triggered file picker', async () => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  await act(async () => root.render(createElement(DatabaseSettings)))

  assert.ok(container.querySelector('.storage-columns') === null)
  assert.ok(container.querySelector('section[aria-label="Download a backup"]'))
  assert.ok(container.querySelector('section[aria-label="Restore a backup"]'))
  assert.ok(button('Download backup'))
  assert.equal(button('Restore backup').disabled, true)

  const input = container.querySelector('input[type="file"][accept=".db"]')
  assert.ok(input)
  assert.ok(input.classList.contains('hidden'))
  let pickerOpened = 0
  input.click = () => { pickerOpened++ }
  await act(async () => button('Choose file').click())
  assert.equal(pickerOpened, 1)

  const backup = new dom.window.File(['SQLite format 3\0'], 'backup.db', {
    type: 'application/octet-stream',
  })
  Object.defineProperty(input, 'files', { configurable: true, value: [backup] })
  await act(async () => {
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  })

  assert.match(container.textContent, /Backup file: backup\.db/)
  assert.ok(button('Change file'))
  assert.equal(button('Restore backup').disabled, false)
  await act(async () => button('Restore backup').click())
  assert.match(container.querySelector('dialog')?.textContent ?? '', /Restore database backup\?/)
  assert.match(container.querySelector('dialog')?.textContent ?? '', /backup\.db/)
  await act(async () => button('Cancel').click())
  assert.ok(container.querySelector('dialog') === null)
})
