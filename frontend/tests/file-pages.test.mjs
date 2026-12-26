import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks } from 'node:module'
import { JSDOM } from 'jsdom'
import { appendFilePage, fileOrderChoices, filePagePath, galleryOrder, orderResources } from '../src/lib/file-pages.ts'

test('files and gallery use the same choices with their respective date keys', () => {
  assert.deepEqual(fileOrderChoices.map(galleryOrder), ['desc', 'asc', 'name', 'name-desc', 'largest', 'smallest'])
  const sorts = fileOrderChoices.map(order => filePagePath({ path: '/files', order, starred: false }).split('sort=')[1])
  assert.deepEqual(sorts, ['newest', 'oldest', 'name', 'name-desc', 'largest', 'smallest'])
})

test('shared and deleted file sorts compare bytes precisely and keep missing sizes last', () => {
  const rows = [{ name: 'folder' }, { name: 'a', sizeBytes: '9007199254740992' }, { name: 'b', sizeBytes: '9007199254740993' }]
  const names = order => orderResources(rows, { order, resource: row => row }).map(row => row.name)
  assert.deepEqual(names('Largest first'), ['b', 'a', 'folder'])
  assert.deepEqual(names('Smallest first'), ['a', 'b', 'folder'])
  assert.deepEqual(names('Newest first'), ['folder', 'a', 'b'])
})

test('server sort and Starred scope apply to the full filtered listing', () => {
  assert.equal(filePagePath({ path: '/files', order: 'Newest first', starred: false }), '/files?limit=100&sort=newest')
  assert.equal(filePagePath({ path: '/files?q=a%26b&folderId=f', order: 'Name', starred: true }), '/files?q=a%26b&folderId=f&limit=100&sort=name&starred=1')
  assert.equal(filePagePath({ path: '/files', order: 'Oldest first', starred: false }), '/files?limit=100&sort=oldest')
})

test('appending a page retains folder totals and server order without duplicating a moved row', () => {
  const first = { files: [{ id: 'b' }, { id: 'a' }], nextCursor: 'a', total: 3, folderCounts: { f: 3 } }
  const last = { files: [{ id: 'b' }, { id: 'c' }], nextCursor: null, total: 3 }
  assert.deepEqual(appendFilePage(first, last), { ...first, files: [...first.files, { id: 'c' }], nextCursor: null })
  assert.throws(() => appendFilePage(first, first), /did not advance/)
})

test('paging is demand-driven, retryable, and ignores a late response after navigation', async t => {
  process.env.NODE_ENV = 'development'
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier.startsWith('@/lib/')) return next(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context)
    return next(specifier, context)
  } })
  t.after(() => hooks.deregister())
  const { useFilePages } = await import('../src/lib/use-file-pages.ts')
  const dom = new JSDOM('<main></main>')
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(document.querySelector('main'))
  t.after(async () => { await act(() => root.unmount()); dom.window.close() })
  const calls = []
  const late = Promise.withResolvers()
  const load = async (url, signal) => {
    calls.push({ url, signal })
    if (calls.length === 2) throw new Error('offline')
    if (calls.length === 4) return late.promise
    const id = String(calls.length)
    return { files: [{ id }], nextCursor: id, total: 1000 }
  }
  let view
  function Probe({ path }) {
    view = useFilePages({ path, counts: path === '/files?limit=100', load })
    return createElement('div', { ref: view.sentinel })
  }
  const render = path => act(async () => root.render(createElement(Probe, { path })))
  await render('/files?limit=100')
  assert.deepEqual(calls.map(call => call.url), ['/files?limit=100&folderCounts=1'])
  await act(async () => view.loadMore())
  assert.equal(view.moreError, 'offline')
  assert.equal(view.page.files.length, 1)
  await act(async () => view.loadMore())
  assert.equal(calls[2].url, '/files?limit=100&cursor=1')
  assert.deepEqual(view.page.files, [{ id: '1' }, { id: '3' }])
  await act(async () => view.loadMore())
  await render('/files?limit=100&q=new')
  assert.ok(calls[3].signal.aborted)
  await act(async () => late.resolve({ files: [{ id: 'old' }], nextCursor: null, total: 3 }))
  assert.deepEqual(view.page.files, [{ id: '5' }])
})
