import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const src = fileURLToPath(new URL('../src', import.meta.url))
let dom, vite, act, createElement, createRoot, DuplicateDialog

before(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ act, createElement } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ DuplicateDialog } = await vite.ssrLoadModule('/src/modules/files/duplicate-dialog.tsx'))
})

after(async () => { await vite?.close(); dom?.window.close() })

function file(name) {
  return new File([new Uint8Array(1024)], name)
}

function mount(context, files) {
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const calls = []
  context.after(async () => {
    await act(async () => root.unmount())
    container.remove()
  })
  const render = props => act(async () => root.render(createElement(DuplicateDialog, {
    files, checked: files.length,
    onCancel: () => calls.push('cancel'), onConfirm: indices => calls.push(indices),
    ...props,
  })))
  const click = label => act(async () => {
    const button = [...container.querySelectorAll('button')].find(item => item.textContent.trim() === label)
    assert.ok(button, `Expected button: ${label}`)
    button.click()
  })
  const summary = () => container.querySelector('[role="status"]').textContent
  return { calls, click, container, render, summary }
}

test('checking reports progress and allows cancellation without confirming an upload', async context => {
  const { calls, click, container, render } = mount(context, [file('first.png'), file('second.png')])
  await render({ checked: 1 })
  const dialog = container.querySelector('dialog')
  assert.equal(dialog.open, true)
  assert.equal(dialog.querySelector('h2').textContent, 'Checking for duplicates')
  const progress = dialog.querySelector('progress')
  assert.equal(progress.value, 1)
  assert.equal(progress.max, 2)
  assert.match(dialog.textContent, /1 of 2 files checked/)
  await render({ checked: 2 })
  assert.equal(progress.value, 2)
  await click('Cancel')
  assert.deepEqual(calls, ['cancel'])
})

test('review groups multiple matches per file, describes existing copies and only skips exact duplicates by default', async context => {
  const files = ['unique.png', 'duplicate.png', 'pending.png', 'similar.png', 'copy.png'].map(file)
  const rows = [
    { index: 1, kind: 'original', name: 'stored.png', fileId: 'stored&one', folderId: 'family and friends', folderName: 'Family', uploadedAt: '2025-11-20T10:30:00.000Z', compressed: true },
    { index: 2, kind: 'pending', name: 'processing.png' },
    { index: 3, kind: 'similar', name: 'nearby.png' },
    { index: 4, kind: 'batch', name: 'duplicate.png' },
    { index: 4, kind: 'current', name: 'copy-stored.png', fileId: 'copy-stored' },
  ]
  const { calls, click, container, render, summary } = mount(context, files)
  await render({ rows })
  const options = [...container.querySelectorAll('input[aria-label^="Upload anyway"]')]
  const suggestions = [...container.querySelectorAll('input[aria-label^="Include in upload"]')]
  assert.equal(suggestions.length, 2)
  assert.ok(suggestions.every(input => input.checked))
  await act(async () => suggestions[0].click())
  assert.match(summary(), /2 of 5 to upload/)
  await act(async () => suggestions[0].click())
  assert.deepEqual(options.map(input => input.getAttribute('aria-label')), ['Upload anyway: duplicate.png', 'Upload anyway: copy.png'])
  assert.equal(options.every(input => !input.checked), true)
  assert.match(container.textContent, /2 exact duplicates/)
  assert.match(summary(), /3 of 5 to upload · 2 skipped · 2\.00 KB saved/)
  assert.match(container.textContent, /In Family/)
  assert.match(container.textContent, /Original was compressed/)
  assert.equal(container.querySelector('time').dateTime, rows[0].uploadedAt)
  const link = container.querySelector('a')
  assert.equal(link.target, '_blank')
  const url = new URL(link.href)
  assert.equal(url.pathname, '/all-files')
  assert.equal(url.searchParams.get('fileId'), 'stored&one')
  assert.equal(url.searchParams.get('folderId'), 'family and friends')

  await click('Upload 3 files')
  await act(async () => options[0].click())
  assert.match(summary(), /4 of 5 to upload · 1 skipped · 1\.00 KB saved/)
  await click('Upload 4 files')
  await click('Upload all duplicates')
  assert.equal(options.every(input => input.checked), true)
  await click('Upload 5 files')
  await click('Skip all duplicates')
  assert.equal(options.every(input => !input.checked), true)
  await click('Upload 3 files')
  assert.deepEqual(calls, [[0, 2, 3], [0, 1, 2, 3], [0, 1, 2, 3, 4], [0, 2, 3]])
})

test('the all-skipped action confirms an empty selection, while an empty match list includes every file', async context => {
  const { calls, click, render, summary } = mount(context, [file('photo.png')])
  await render({ rows: [{ index: 0, kind: 'current', name: 'saved.png' }] })
  assert.match(summary(), /0 of 1 to upload · 1 skipped/)
  await click('Finish without uploading')
  await render({ rows: [] })
  await click('Upload 1 file')
  assert.deepEqual(calls, [[], [0]])
})
