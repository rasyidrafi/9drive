import assert from 'node:assert/strict'
import { afterEach, test } from 'bun:test'
import { loadPortableAnimation } from '../src/components/drive/animation-portable.ts'

const original = { fetch: globalThis.fetch, document: globalThis.document, createImageBitmap: globalThis.createImageBitmap }
afterEach(() => Object.assign(globalThis, original))
const gif = Uint8Array.from(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAAKAAAALAAAAAABAAEAAAICRAEAIfkEABQAAAAsAAAAAAEAAQAAAgJEAQA7', 'base64'))
function install(data, options = {}) {
  const images = [], calls = [], draws = []
  globalThis.fetch = async (...args) => { calls.push(args); return new Response(data, { headers: options.headers }) }
  globalThis.document = { createElement: () => {
    const canvas = { width: 0, height: 0, getContext: () => ({ canvas,
      drawImage: (...args) => draws.push(args), clearRect() {}, fillRect() {}, getImageData: () => ({}), putImageData() {},
    }) }
    return canvas
  } }
  globalThis.createImageBitmap = async (input) => {
    if (options.failAt === images.length) throw new Error('decode failure')
    const bitmap = { width: input.width ?? 1, height: input.height ?? 1, closed: false, close() { this.closed = true } }
    images.push(bitmap)
    return bitmap
  }
  return { images, calls, draws }
}
function chunk(name, bytes) {
  const out = Buffer.alloc(8 + bytes.length + (bytes.length & 1))
  out.write(name); out.writeUInt32LE(bytes.length, 4); Buffer.from(bytes).copy(out, 8)
  return out
}
function webp() {
  const vp8x = Buffer.alloc(10); vp8x[0] = 2
  const anim = Buffer.alloc(6)
  const encoded = chunk('VP8L', [0x2f, 0, 0, 0, 0])
  const frame = Buffer.alloc(16); frame[12] = 25
  const body = Buffer.concat([Buffer.from('WEBP'), chunk('VP8X', vp8x), chunk('ANIM', anim), chunk('ANMF', Buffer.concat([frame, encoded])), chunk('ANMF', Buffer.concat([frame, encoded]))])
  const header = Buffer.alloc(8); header.write('RIFF'); header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}
test('decodes GIF frames and retains snapshots with timeline and isolated fetch', async () => {
  const { images, calls, draws } = install(gif)
  const clip = await loadPortableAnimation({ src: '/image', mimeType: 'image/gif' })
  assert.equal(clip?.complete, true)
  assert.deepEqual(clip.frames.map(frame => [frame.startMs, frame.durationMs]), [[0, 100], [100, 200]])
  assert.equal(draws.length, 2)
  assert.equal(images[0].closed, true); assert.equal(images[1].closed, false)
  assert.equal(calls[0][1].credentials, 'omit'); assert.equal(calls[0][1].referrerPolicy, 'no-referrer')
})
test('decodes animated WebP and respects supplied timing', async () => {
  install(webp())
  const clip = await loadPortableAnimation({ src: '/image', mimeType: 'image/webp', delaysMs: [70, 80] })
  assert.equal(clip?.decodedMs, 150)
  assert.equal(clip.frames.length, 2)
})
test('rejects malformed data, static GIF, oversized dimensions and invalid timing', async () => {
  install(gif.subarray(0, gif.length - 1))
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  const staticGif = Uint8Array.from([...gif.subarray(0, 42), 0x3b])
  install(staticGif)
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  const huge = gif.slice(); huge[6] = 255; huge[7] = 255
  install(huge)
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  install(gif)
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif', delaysMs: [1, 120001] }), undefined)
})
test('releases all images after decoding failure and abort', async () => {
  const { images } = install(gif, { failAt: 2 })
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  assert.ok(images.every(image => image.closed))
  const abort = new AbortController(); abort.abort()
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif', signal: abort.signal }), undefined)
})
test('rejects excessive content length before decoding', async () => {
  const { images } = install(gif, { headers: { 'content-length': String(17 * 1024 * 1024) } })
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  assert.equal(images.length, 0)
})
test('rejects oversized streamed input and mismatched WebP encoded dimensions', async () => {
  const { images } = install(gif)
  let cancelled = false
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(9 * 1024 * 1024)) },
    cancel() { cancelled = true },
  }))
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  assert.equal(cancelled, true)
  assert.equal(images.length, 0)
  const invalid = webp()
  const offset = invalid.indexOf(Buffer.from('VP8L'))
  invalid[offset + 9] = 1
  install(invalid)
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/webp' }), undefined)
})

test('normalizes MIME and ignores mismatched timing metadata', async () => {
  install(gif)
  const clip = await loadPortableAnimation({ src: '/', mimeType: ' Image/GIF; charset=binary ', delaysMs: [500] })
  assert.equal(clip?.decodedMs, 300)
})
test('does not fetch when bitmap decoding is unavailable', async () => {
  const { calls } = install(gif)
  globalThis.createImageBitmap = undefined
  assert.equal(await loadPortableAnimation({ src: '/', mimeType: 'image/gif' }), undefined)
  assert.equal(calls.length, 0)
})
