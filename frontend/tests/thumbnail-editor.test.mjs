import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, ThumbnailEditor, ThumbnailWorkflow
let root, container, props
const thumbnailVersion = 'a'.repeat(64)
const nextThumbnailVersion = 'b'.repeat(64)

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  globalThis.HTMLElement = dom.window.HTMLElement
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: dom.window.localStorage })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  ;({ ThumbnailEditor } = await vite.ssrLoadModule('/src/components/drive/ThumbnailEditor.tsx'))
  ;({ ThumbnailWorkflow } = await vite.ssrLoadModule('/src/components/drive/ThumbnailWorkflow.tsx'))
  const { setAuthSession } = await vite.ssrLoadModule('/src/lib/auth.ts')
  const { bindThumbnailSession } = await vite.ssrLoadModule('/src/lib/thumbnail-policy.ts')
  const token = `x.${Buffer.from(JSON.stringify({
    sub: 'owner', sid: 'thumbnail-editor', exp: Math.floor(Date.now() / 1000) + 3600,
  })).toString('base64url')}.x`
  setAuthSession({
    accessToken: token, sessionId: 'thumbnail-editor',
    user: { id: 'owner', name: 'Test', email: 'owner@example.test', role: 'admin' },
  })
  bindThumbnailSession()
})

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
  container = undefined
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render(overrides = {}) {
  props = { src: 'blob:original', initialX: 0.5, initialY: 0.5, onCancel() {}, async onSave() {}, ...overrides }
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(createElement('section', { id: 'fullscreen-parent' }, createElement(ThumbnailEditor, props))))
}

async function renderWorkflow(overrides) {
  const settings = { x: 0.25, y: 0.75, timestampMs: 500, status: 'ready', thumbnailVersion }
  const writes = []
  const paths = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const { pathname, search } = new URL(url)
    paths.push(pathname + search)
    // WHY: Saved stills now load through the authorized preview batch, not a direct GET.
    if (pathname === '/files/batch/thumbnails' && options.method === 'POST') {
      const { items } = JSON.parse(options.body)
      return Response.json({ items: items.map(({ id, version }) => ({ id, version, state: 'resolve' })) })
    }
    if (pathname.endsWith('/thumbnail')) {
      const header = Buffer.from('524946461600000057454250565038580a00000000000000090000090000', 'hex')
      return new Response(header, { headers: { 'Content-Type': 'image/webp' } })
    }
    if (options.method !== 'PUT') return Response.json(settings)
    const value = JSON.parse(options.body)
    writes.push(value)
    return Response.json({ ...settings, ...value, thumbnailVersion: nextThumbnailVersion })
  })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(ThumbnailWorkflow, {
    fileId: 'animated', isAnimatedImage: true, imageSrc: 'blob:original',
    close() {}, report() {}, onSaving() {}, ...overrides,
  })))
  return { writes, paths }
}

test('saves a selected animation frame using its still preview and timestamp', async () => {
  const { writes } = await renderWorkflow({ action: 'frame', frame: { timestampMs: 0, src: 'blob:still' } })
  assert.equal(image().getAttribute('src'), 'blob:still')
  await load(100, 100)
  await act(async () => button('Save position').click())
  assert.deepEqual(writes, [{ x: 0.25, y: 0.75, timestampMs: 0 }])
})

test('repositions the saved still for an animation without submitting a new timestamp', async () => {
  globalThis.Image = class {
    naturalWidth = 10
    naturalHeight = 10
    async decode() {}
  }
  onTestFinished(() => { delete globalThis.Image })
  const { paths, writes } = await renderWorkflow({ action: 'position' })
  await flush()
  assert.ok(paths.includes(`/files/animated/thumbnail?v=${thumbnailVersion}`))
  assert.match(image().getAttribute('src'), /^blob:/)
  assert.notEqual(image().getAttribute('src'), 'blob:original')
  await load(100, 100)
  await act(async () => button('Reset').click())
  await act(async () => button('Save position').click())
  assert.deepEqual(writes, [{ x: 0.5, y: 0.5 }])
})

test('restores automatic animation thumbnails without loading the original', async () => {
  const { paths, writes } = await renderWorkflow({ action: 'restore' })
  await act(async () => button('Restore').click())
  assert.ok(paths.every(path => path.endsWith('/thumbnail-settings')))
  assert.deepEqual(writes, [{ x: 0.5, y: 0.5, timestampMs: null }])
})

test('static image repositioning still uses the original image', async () => {
  const { paths } = await renderWorkflow({ action: 'position', isAnimatedImage: false })
  assert.ok(paths.every(path => path.endsWith('/thumbnail-settings')))
  assert.equal(image().getAttribute('src'), 'blob:original')
})
async function rerender(overrides) {
  props = { ...props, ...overrides }
  await act(async () => root.render(createElement('section', { id: 'fullscreen-parent' }, createElement(ThumbnailEditor, props))))
}
const editor = () => container.querySelector('.thumbnail-editor')
const art = () => container.querySelector('.thumbnail-editor-art')
const image = () => art().querySelector('img')
const frame = () => art().querySelector('.thumbnail-editor-frame')
const button = label => [...container.querySelectorAll('button')].find(item => item.textContent.trim() === label)
const preview = label => [...container.querySelectorAll('.thumbnail-editor-preview')].find(item => item.textContent.includes(label))
const position = () => preview('Desktop').querySelector('img').style.objectPosition.split(' ').map(value => parseFloat(value) / 100)
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} should be close to ${expected}`)

async function flush() {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

async function load(width, height) {
  Object.defineProperties(image(), {
    naturalWidth: { configurable: true, value: width }, naturalHeight: { configurable: true, value: height },
  })
  await act(async () => image().dispatchEvent(new window.Event('load')))
}
async function key(key, options = {}) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  await act(async () => art().dispatchEvent(event))
  return event
}
function mockPointerCapture() {
  const node = art()
  const captured = new Set()
  node.getBoundingClientRect = () => ({ left: 10, top: 20, width: 200, height: 400, right: 210, bottom: 420 })
  node.setPointerCapture = id => captured.add(id)
  node.hasPointerCapture = id => captured.has(id)
  node.releasePointerCapture = id => captured.delete(id)
  return captured
}
async function pointer(type, x, y, pointerId = 1, extra = {}) {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0, ...extra })
  Object.defineProperty(event, 'pointerId', { value: pointerId })
  Object.defineProperty(event, 'pointerType', { value: extra.pointerType ?? 'mouse' })
  await act(async () => art().dispatchEvent(event))
  return event
}

test('renders inline in the viewer with a labeled details panel, using the supplied blob and frame time', async () => {
  await render({ src: 'blob:video-frame', timestampMs: 3_661_234 })
  assert.ok(container.querySelector('dialog') === null)
  assert.equal(editor().parentElement.id, 'fullscreen-parent')
  assert.equal(editor().querySelector('aside.media-details').getAttribute('aria-labelledby'), container.querySelector('h2').id)
  assert.match(container.textContent, /New frame at 1:01:01\.234/)
  assert.equal(image().getAttribute('src'), 'blob:video-frame')
  assert.equal(button('Save position').disabled, true)
  await load(540, 960)
  assert.equal(button('Save position').disabled, false)
  assert.equal(art().tabIndex, 0)
  assert.equal(art().getAttribute('role'), 'slider')
  assert.equal(art().getAttribute('aria-orientation'), 'vertical')
  assert.equal(art().getAttribute('aria-valuetext'), '50% from the top')
  assert.match(document.getElementById(art().getAttribute('aria-describedby').split(' ')[0]).textContent, /arrow keys/)
})

test('shows exact cover geometry and both object-position coordinates in both previews', async () => {
  await render({ initialX: 0.2, initialY: 0.24 })
  await load(540, 960)
  const desktopHeight = (540 / 960) / 1.62
  near(parseFloat(frame().style.width), 100)
  near(parseFloat(frame().style.height), desktopHeight * 100)
  near(parseFloat(frame().style.top), 0.24 * (1 - desktopHeight) * 100)
  assert.equal(preview('Desktop').getAttribute('aria-pressed'), 'true')
  assert.equal(preview('Desktop').querySelector('img').style.aspectRatio, '1.62 / 1')
  assert.equal(preview('Mobile').querySelector('img').style.aspectRatio, '1.43 / 1')
  assert.deepEqual(position(), [0.2, 0.24])
  assert.equal(preview('Mobile').querySelector('img').style.objectPosition, '20% 24%')
  await act(async () => preview('Mobile').click())
  const mobileHeight = (540 / 960) / 1.43
  near(parseFloat(frame().style.height), mobileHeight * 100)
  near(parseFloat(frame().style.top), 0.24 * (1 - mobileHeight) * 100)
  assert.equal(preview('Mobile').getAttribute('aria-pressed'), 'true')
  assert.deepEqual(position(), [0.2, 0.24])
})

test('drags the grid without jumping, captures the pointer, clamps and releases', async () => {
  await render({ initialX: 0.2, initialY: 0.24 })
  await load(540, 960)
  const captured = mockPointerCapture()
  const initialTop = parseFloat(frame().style.top)
  await pointer('pointerdown', 110, 140)
  assert.equal(captured.has(1), true)
  near(parseFloat(frame().style.top), initialTop)
  assert.ok(document.activeElement === art())
  await pointer('pointermove', 500, 900, 2) // A second pointer must not steal the drag.
  near(position()[1], 0.24)
  await pointer('pointermove', 500, 900)
  assert.deepEqual(position(), [0.2, 1])
  await pointer('pointerup', 500, 900)
  assert.equal(captured.has(1), false)
  await pointer('pointerdown', 110, 20) // Outside the frame centers it at the tap, then clamps.
  await pointer('pointerup', 110, 20)
  assert.deepEqual(position(), [0.2, 0])
})

test('supports keyboard positioning on the correct axis when the selected ratio changes', async () => {
  await render({ initialX: 0.3, initialY: 0.4 })
  await load(1500, 1000) // Between the two preview aspect ratios.
  let parentKeys = 0
  const onParentKey = () => { parentKeys++ }
  document.addEventListener('keydown', onParentKey)
  assert.equal((await key('ArrowUp')).defaultPrevented, true)
  near(position()[0], 0.3)
  near(position()[1], 0.39)
  await key('ArrowDown', { shiftKey: true })
  near(position()[1], 0.49)
  assert.equal(parentKeys, 0)
  document.removeEventListener('keydown', onParentKey)
  await act(async () => preview('Mobile').click())
  near(parseFloat(frame().style.height), 100)
  near(parseFloat(frame().style.width), 1.43 / 1.5 * 100)
  assert.equal(art().getAttribute('aria-orientation'), 'horizontal')
  await key('ArrowDown')
  near(position()[1], 0.49)
  await key('ArrowLeft')
  near(position()[0], 0.28)
  await key('ArrowRight', { shiftKey: true })
  near(position()[0], 0.38)
  assert.equal(art().getAttribute('aria-valuenow'), '38')
  assert.match(document.getElementById(art().getAttribute('aria-describedby').split(' ')[1]).textContent, /Horizontal position 38%, vertical position 49%/)
  await key('End')
  assert.equal(position()[0], 1)
  await key('Home')
  assert.equal(position()[0], 0)
})

test('disables the crop control for a perfect fit and enables it for a different ratio', async () => {
  await render()
  await load(1620, 1000)
  assert.equal(art().getAttribute('role'), 'group')
  assert.equal(art().getAttribute('aria-disabled'), 'true')
  assert.equal(art().tabIndex, -1)
  assert.match(container.textContent, /image fits the selected preview/)
  await act(async () => preview('Mobile').click())
  assert.equal(art().getAttribute('role'), 'slider')
  assert.equal(art().getAttribute('aria-orientation'), 'horizontal')
  assert.equal(art().tabIndex, 0)
})

test('supports horizontal pointer drags for landscape images and resets both axes', async () => {
  let saved
  await render({ initialX: -5, initialY: 3, onSave: async (x, y) => { saved = [x, y] } })
  await load(2400, 1000)
  assert.deepEqual(position(), [0, 1])
  mockPointerCapture()
  await pointer('pointerdown', 100, 220)
  await pointer('pointermove', 600, 220)
  await pointer('pointerup', 600, 220)
  assert.deepEqual(position(), [1, 1])
  await act(async () => button('Reset').click())
  assert.deepEqual(position(), [0.5, 0.5])
  await act(async () => button('Save position').click())
  assert.deepEqual(saved, [0.5, 0.5])
  assert.ok(editor()) // The parent closes after a successful save.
})

test('handles touch dragging and stops updates after pointer cancellation', async () => {
  await render({ initialX: 0.5, initialY: 0.5 })
  await load(540, 960)
  mockPointerCapture()
  await pointer('pointerdown', 110, 220, 7, { pointerType: 'touch' })
  await pointer('pointermove', 110, 300, 7, { pointerType: 'touch' })
  const moved = position()[1]
  assert.ok(moved > 0.5)
  await pointer('pointercancel', 110, 300, 7, { pointerType: 'touch' })
  await pointer('pointermove', 110, 400, 7, { pointerType: 'touch' })
  near(position()[1], moved)
})

test('handles failed and pending saves inline, prevents duplicates and allows retry or cancel', async () => {
  let rejectSave, calls = 0, cancels = 0
  await render({
    onCancel: () => { cancels++ },
    onSave: () => { calls++; return new Promise((_, reject) => { rejectSave = reject }) },
  })
  await load(540, 960)
  await act(async () => { const save = button('Save position'); save.click(); save.click() })
  assert.equal(calls, 1)
  assert.equal(button('Save position').disabled, true)
  assert.equal(button('Save position').getAttribute('aria-busy'), 'true')
  assert.equal(button('Cancel').disabled, true)
  await act(async () => editor().querySelector('[aria-label="Close thumbnail editor"]').click())
  assert.equal(cancels, 0)
  await act(async () => rejectSave(new Error('Save failed, please retry.')))
  assert.match(container.querySelector('[role=alert]').textContent, /Save failed, please retry/)
  assert.equal(button('Save position').disabled, false)
  await act(async () => button('Save position').click())
  assert.equal(calls, 2)
  assert.ok(container.querySelector('[role=alert]') === null)
  await act(async () => rejectSave('offline'))
  assert.match(container.querySelector('[role=alert]').textContent, /Could not save position/)
  await act(async () => button('Cancel').click())
  assert.equal(cancels, 1)
  await act(async () => editor().querySelector('[aria-label="Close thumbnail editor"]').click())
  assert.equal(cancels, 2)
})

test('shows a loading error and never saves an unavailable image', async () => {
  let calls = 0
  await render({ onSave: async () => { calls++ } })
  await act(async () => image().dispatchEvent(new window.Event('error')))
  assert.match(container.querySelector('[role=alert]').textContent, /Could not load the image/)
  assert.equal(button('Save position').disabled, true)
  await act(async () => button('Save position').click())
  assert.equal(calls, 0)
})

test('keeps edits across ordinary rerenders but resets for a new source or video frame', async () => {
  await render({ initialX: 0.2, initialY: 0.3 })
  await load(540, 960)
  await key('ArrowDown')
  await rerender({ initialX: 0.7, initialY: 0.8 })
  near(position()[1], 0.31)
  await rerender({ src: 'blob:new-frame', timestampMs: 0 })
  assert.ok(preview('Desktop').querySelector('.skeleton-bone'))
  assert.equal(button('Save position').disabled, true)
  assert.match(container.textContent, /New frame at 0:00\.000/)
  await load(1600, 900)
  assert.deepEqual(position(), [0.7, 0.8])
  assert.equal(button('Save position').disabled, false)
  await rerender({ timestampMs: 300 })
  assert.deepEqual(position(), [0.7, 0.8])
  assert.equal(button('Save position').disabled, false)
})


test('keeps one drawer while settings and preview images load', async () => {
  await render({ src: undefined })
  const drawer = editor().querySelector('aside')
  assert.equal(drawer.querySelectorAll('.thumbnail-editor-preview .skeleton-bone').length, 2)
  assert.equal(button('Save position').disabled, true)
  await rerender({ src: 'blob:loaded', initialX: 0.25, initialY: 0.8 })
  assert.ok(editor().querySelector('aside') === drawer)
  assert.ok(drawer.querySelector('.thumbnail-editor-skeleton'))
  await load(540, 960)
  assert.ok(editor().querySelector('aside') === drawer)
  assert.ok(drawer.querySelector('.skeleton-bone') === null)
  assert.deepEqual(position(), [0.25, 0.8])
})

afterEach(() => mock.restore())
