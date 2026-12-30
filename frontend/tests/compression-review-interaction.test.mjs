import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const job = {
  id: 'job/1?x#y', fileId: 'file-1', name: 'Holiday photo.jpg',
  mimeType: 'image/jpeg', outputMime: 'image/webp', originalBytes: '1000', outputBytes: '500', expiresAt: null,
}
const endpoint = '/compression/jobs/job%2F1%3Fx%23y'
const token = 'scoped preview&token'
const src = fileURLToPath(new URL('../src', import.meta.url))
let dom, vite, createElement, act, createRoot, CompressionReview, root, container
let calls, events

let blockedFetch

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  blockedFetch = spyOn(globalThis, 'fetch').mockImplementation(() => assert.fail('review requests must use mocked apiFetch'))
  dom = new JSDOM('<!doctype html><body></body>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  dom.window.HTMLDialogElement.prototype.close = function () { this.open = false }
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  globalThis.compressionReviewTestFetch = (path, options) => new Promise((resolve, reject) => {
    calls.push({ path, options, resolve, reject })
  })
  vite = await createServer({
    configFile: false, envFile: false,
    plugins: [{
      name: 'mock-review-api', enforce: 'pre',
      resolveId(id) {
        if (id === `${src}/lib/api`) return '\0review-api'
        if (id === './compression-review-player') return '\0review-player'
      },
      load(id) {
        if (id === '\0review-player') return `
          import { createElement } from 'react'
          export function CompressionReviewPlayer({url, mimeType, title, onDimensions, onError}) {
            return mimeType.startsWith('video/')
              ? createElement('video', {src: url, controls: true, preload: 'metadata', playsInline: true,
                  'aria-label': title, onLoadedMetadata: e => onDimensions({ width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight }), onError})
              : createElement('img', {src: url, alt: title,
                  onLoad: e => onDimensions({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight }), onError})
          }
        `
        if (id === '\0review-api') return `
          export { API_URL, formatBytes, formatDate } from '/src/lib/api.ts'
          export const apiFetch = (...args) => globalThis.compressionReviewTestFetch(...args)
        `
      },
    }],
    resolve: { alias: { '@': src } },
    server: { middlewareMode: true, ws: false, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  ;({ CompressionReview } = await vite.ssrLoadModule('/src/modules/settings/compression-review.tsx'))
})

async function unmount() {
  if (root) await act(async () => root.unmount())
  root = undefined
}
afterEach(async () => { await unmount(); container?.remove() })
afterAll(async () => { await vite?.close(); dom?.window.close(); delete globalThis.compressionReviewTestFetch; blockedFetch?.mockRestore() })

async function render(item = job) {
  if (!root) {
    calls = []; events = []
    container = document.createElement('div'); document.body.append(container)
    root = createRoot(container)
  }
  await act(async () => root.render(createElement(CompressionReview, {
    job: item, onChanged: () => events.push('changed'), onClose: () => events.push('closed'),
  })))
}

function assertPreviewRequest(call, path = `${endpoint}/preview`) {
  assert.equal(call.path, path)
  assert.ok(call.options.signal instanceof AbortSignal)
  assert.equal(call.options.signal.aborted, false)
  assert.deepEqual(call.options, { method: 'POST', body: '{}', signal: call.options.signal })
}

function assertMediaUrl(node, path, expectedToken = token) {
  const url = new URL(node.getAttribute('src'), window.location.href)
  assert.ok(url.pathname.endsWith(path), url.pathname)
  assert.deepEqual([...url.searchParams.entries()], [['token', expectedToken]])
  assert.equal(url.hash, '')
  assert.doesNotMatch(url.href, /authorization|bearer|access_token/i)
}

const media = () => [...container.querySelectorAll('img, video')]
const resolve = (call, value) => act(async () => call.resolve(value))
const reject = (call, error) => act(async () => call.reject(error))
async function click(label) {
  const button = [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === label)
  assert.ok(button && !button.disabled, `expected enabled ${label} button`)
  await act(async () => button.click())
}

test('preview POST supplies one short-lived token for correctly encoded image URLs and alt text', async () => {
  await render()
  assert.equal(calls.length, 1)
  assertPreviewRequest(calls[0])
  assert.deepEqual(media(), [])
  await resolve(calls[0], { token, access_token: 'must-not-be-used' })
  assert.deepEqual(media().map((image) => [image.tagName, image.alt]), [
    ['IMG', `Original: ${job.name}`], ['IMG', `Compressed: ${job.name}`],
  ])
  assertMediaUrl(media()[0], `${endpoint}/original`)
  assertMediaUrl(media()[1], `${endpoint}/output`)
})

test('both video players load independently and identify the five-second preview', async () => {
  await render({ ...job, name: 'Trip clip.mov', mimeType: 'video/quicktime', outputMime: 'video/mp4' })
  await resolve(calls[0], { token })
  const videos = media()
  assert.equal(videos.length, 2)
  for (const [index, title] of ['Original', 'Compressed'].entries()) {
    const video = videos[index]
    assert.equal(video.tagName, 'VIDEO')
    assert.equal(video.controls, true)
    assert.equal(video.preload, 'metadata')
    assert.equal(video.playsInline, true)
    assert.equal(video.getAttribute('aria-label'), `${title}: Trip clip.mov`)
    assertMediaUrl(video, `${endpoint}/${index === 0 ? 'original' : 'output'}`)
    const width = 640 - index * 320
    const height = 480 - index * 240
    Object.defineProperties(video, { videoWidth: { value: width }, videoHeight: { value: height } })
    await act(async () => video.dispatchEvent(new window.Event('loadedmetadata')))
    if (index === 0) assert.match(container.querySelector('dialog [id$="-description"]').textContent, /Trip clip\.mov · First 5 seconds/)
  }
})

test('request failures and missing tokens are retryable; a media error is scoped to its pane', async () => {
  await render()
  await reject(calls[0], new Error('Preview request failed'))
  assert.match(container.querySelector('[role="alert"]').textContent, /Preview request failed/)
  await click('Retry preview')
  assertPreviewRequest(calls[1])
  await resolve(calls[1], { token: 123 })
  assert.match(container.querySelector('[role="alert"]').textContent, /did not return a preview token/)
  assert.deepEqual(media(), [])
  await click('Retry preview')
  assertPreviewRequest(calls[2])
  await resolve(calls[2], { token })
  const [original, output] = media()
  const pane = original.closest('section')
  await act(async () => original.dispatchEvent(new window.Event('error')))
  assert.match(pane.textContent, /Preview could not be loaded\./)
  assert.deepEqual(media(), [output])
  await click('Retry preview')
  assertPreviewRequest(calls[3])
  assert.deepEqual(media(), [])
  await resolve(calls[3], { token: 'fresh token' })
  assert.equal(media().length, 2)
  assertMediaUrl(media()[0], `${endpoint}/original`, 'fresh token')
  assertMediaUrl(media()[1], `${endpoint}/output`, 'fresh token')
  assert.equal(calls.length, 4)
})

test('switching jobs clears the prior token and ignores responses from superseded requests', async () => {
  await render()
  await resolve(calls[0], { token })
  await render({ ...job, id: 'second' })
  assert.equal(calls[0].options.signal.aborted, true)
  assert.deepEqual(media(), [])
  assertPreviewRequest(calls[1], '/compression/jobs/second/preview')
  await render({ ...job, id: 'third' })
  assert.equal(calls[1].options.signal.aborted, true)
  assertPreviewRequest(calls[2], '/compression/jobs/third/preview')
  await resolve(calls[1], { token: 'stale token' })
  assert.deepEqual(media(), [])
  await resolve(calls[2], { token: 'third token' })
  assert.equal(media().length, 2)
  assertMediaUrl(media()[0], '/compression/jobs/third/original', 'third token')
  assertMediaUrl(media()[1], '/compression/jobs/third/output', 'third token')
  assert.equal(calls.length, 3)
})

test('unmount aborts an in-flight preview and ignores even a late successful payload', async () => {
  await render()
  const [pending] = calls
  assertPreviewRequest(pending)
  await unmount()
  assert.equal(pending.options.signal.aborted, true)
  let tokenReads = 0
  await resolve(pending, { get token() { tokenReads += 1; return token } })
  assert.equal(tokenReads, 0)
  assert.equal(container.childElementCount, 0)
  assert.deepEqual(events, [])
})

for (const action of ['replace', 'discard']) {
  test(`${action} POSTs only after the intended choice and notifies change before closing`, async () => {
    await render()
    assert.match(container.querySelector('[role="note"]').textContent, /Replacing permanently deletes the original/)
    if (action === 'replace') {
      await resolve(calls[0], { token })
      for (const image of media()) {
        Object.defineProperties(image, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } })
        await act(async () => image.dispatchEvent(new window.Event('load')))
      }
      await click('Replace original')
      assert.match(container.querySelector('[role="group"]').textContent, /Permanently replace this file.*This cannot be undone/)
      assert.equal(calls.length, 1)
      await click('Cancel')
      assert.equal(calls.length, 1)
      assert.ok(container.querySelector('[role="group"]') === null)
      await click('Replace original')
      assert.equal(calls.length, 1)
    }
    await click(action === 'replace' ? 'Replace permanently' : 'Keep original')
    assert.equal(calls.length, 2)
    const [, request] = calls
    assert.equal(request.path, `${endpoint}/${action}`)
    assert.deepEqual(request.options, { method: 'POST', body: '{}' })
    assert.deepEqual(events, [])
    await resolve(request)
    assert.deepEqual(events, ['changed', 'closed'])
  })
}

test('replacement waits for each preview independently and a failed preview blocks it', async () => {
  await render()
  const replace = () => [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Replace original')
  assert.equal(replace().disabled, true)
  await resolve(calls[0], { token })
  const [original, output] = media()
  assert.equal(container.querySelectorAll('.compression-review__stage[aria-busy="true"]').length, 2)
  Object.defineProperties(original, { naturalWidth: { value: 640 }, naturalHeight: { value: 480 } })
  await act(async () => original.dispatchEvent(new window.Event('load')))
  assert.equal(container.querySelectorAll('.compression-review__stage[aria-busy="true"]').length, 1)
  assert.equal(replace().disabled, true)
  Object.defineProperties(output, { naturalWidth: { value: 320 }, naturalHeight: { value: 240 } })
  await act(async () => output.dispatchEvent(new window.Event('load')))
  assert.equal(replace().disabled, false)
  await act(async () => output.dispatchEvent(new window.Event('error')))
  assert.equal(replace().disabled, true)
})


test('review permits deliberate replacement when only the original preview is unavailable', async () => {
  await render()
  await resolve(calls[0], { token })
  const [original, output] = media()
  await act(async () => original.dispatchEvent(new window.Event('error')))
  const replace = () => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === 'Replace original')
  assert.equal(replace().disabled, true)
  Object.defineProperties(output, { naturalWidth: { value: 320 }, naturalHeight: { value: 240 } })
  await act(async () => output.dispatchEvent(new window.Event('load')))
  assert.equal(replace().disabled, false)
  assert.match(container.textContent, /Original preview unavailable/)
  await click('Replace original')
  assert.equal(calls.length, 1)
  await click('Replace permanently')
  assert.equal(calls[1].path, `${endpoint}/replace`)
})
