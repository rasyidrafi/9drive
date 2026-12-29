import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Exercise the real cache with controllable scheduler and image-decode races.
// The production singletons are not invoked by these factory instances.
const entry = 'thumbnail-cache-test-entry'
const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  plugins: [{
    name: entry,
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === entry) return `\0${entry}`
      if (importer?.endsWith('/thumbnail-cache.ts') && id === './thumbnail-queue') return '\0thumbnail-scheduler-stub'
      if (importer?.endsWith('/thumbnail-cache.ts') && id === './thumbnail-policy') return '\0thumbnail-policy-stub'
      return null
    },
    load(id) {
      if (id === `\0${entry}`) return `export * from ${JSON.stringify(fileURLToPath(new URL('../src/lib/thumbnail-cache.ts', import.meta.url)))}`
      if (id === '\0thumbnail-scheduler-stub') return 'export function scheduleThumbnail() { throw new Error("unused singleton") }'
      if (id === '\0thumbnail-policy-stub') return 'export const thumbnailReuse = true; export const canReuseSession = () => true'
      return null
    },
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { createThumbnailCache } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

const path = (id, version = 'v1') => `/files/${encodeURIComponent(id)}/thumbnail?v=${version}`

// A dimension-bearing header is sufficient for the cache; decoding is mocked.
function webpBlob(width, height, extra = '') {
  const bytes = new Uint8Array(30 + Buffer.byteLength(extra))
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from('WEBPVP8X'), 8)
  view.setUint32(16, 10, true)
  const w = width - 1
  const h = height - 1
  bytes.set([w & 255, (w >> 8) & 255, (w >> 16) & 255, h & 255, (h >> 8) & 255, (h >> 16) & 255], 24)
  bytes.set(Buffer.from(extra), 30)
  return new Blob([bytes], { type: 'image/webp' })
}

function simpleWebpBlob(kind, width, height) {
  const lossless = kind === 'VP8L'
  const bytes = new Uint8Array(lossless ? 26 : 30)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from(`WEBP${kind}`), 8)
  view.setUint32(16, lossless ? 5 : 10, true)
  if (lossless) {
    bytes[20] = 0x2f
    view.setUint32(21, ((height - 1) << 14) | (width - 1), true)
  } else {
    bytes.set([0x9d, 0x01, 0x2a], 23)
    view.setUint16(26, width, true)
    view.setUint16(28, height, true)
  }
  return new Blob([bytes], { type: 'image/webp' })
}

function harness(settings = {}) {
  const requests = []
  const images = []
  const created = []
  const revoked = []
  let reusable = true
  const cache = createThumbnailCache({
    schedule({ path: requestPath, priority, readyOnly }) {
      const result = Promise.withResolvers()
      const request = { path: requestPath, priority, readyOnly, result, cancels: 0, promotions: 0 }
      requests.push(request)
      return {
        ready: result.promise,
        cancel() { request.cancels++ },
        promote() { request.promotions++ },
      }
    },
    reuse: true,
    canReuse: () => reusable,
    maxBytes: 1720,
    maxEntries: 4,
    profileEdge: 10,
    createImage() {
      const gate = Promise.withResolvers()
      const image = {
        src: '', naturalWidth: 10, naturalHeight: 10, gate, decode: () => gate.promise,
        removeAttribute(name) { if (name === 'src') this.src = '' },
      }
      images.push(image)
      return image
    },
    createUrl(blob) {
      const url = `blob:test-${created.length + 1}`
      created.push({ url, blob })
      return url
    },
    revokeUrl(url) { revoked.push(url) },
    ...settings,
  })
  async function respond(index, { decode = true, data = '', width = 10, height = 10 } = {}) {
    const previousImages = images.length
    requests[index].result.resolve(webpBlob(width, height, data))
    await nextTurn()
    const newImages = images.slice(previousImages)
    if (decode) for (const image of newImages) image.gate.resolve()
    await nextTurn()
    return newImages
  }
  return { cache, requests, images, created, revoked, respond, setReusable(value) { reusable = value } }
}

test('shares in-flight work, promotes it, and retains a decoded URL through the last release', async () => {
  const h = harness()
  const first = h.cache.acquire(path('file'), 'prefetch')
  const second = h.cache.acquire(path('file'), 'visible')
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].promotions, 1)
  second.promote()
  assert.equal(h.requests[0].promotions, 1)
  assert.equal(first.url, null)
  await h.respond(0)
  const [url1, url2] = await Promise.all([first.ready, second.ready])
  assert.equal(url1, url2)
  assert.equal(first.url, url1)
  first.release()
  first.release()
  assert.deepEqual(h.revoked, [])
  second.release()
  const warm = h.cache.acquire(path('file'), 'visible')
  assert.equal(warm.url, url1)
  assert.equal(await warm.ready, url1)
  assert.equal(h.requests.length, 1)
  assert.deepEqual(h.cache.stats(), {
    acquisitions: 3, memoryHits: 1, inflightJoins: 1, requestsStarted: 1,
    fetchesCompleted: 1, fetchedBytes: 30, decodesStarted: 1, decodesCompleted: 1,
    decodeFailures: 0, failures: 0, cancellations: 0, evictions: 0,
    admissionBypasses: 0, sessionBypasses: 0, invalidatedEntries: 0,
    supersededEntries: 0, clears: 0, residentEntries: 1, residentBytes: 430,
    activeEntries: 1, activeReferences: 1,
  })
  warm.release()
  h.cache.clear()
  assert.equal(h.images[0].src, '')
  assert.deepEqual(h.revoked, [url1])
  assert.equal(h.cache.stats().residentBytes, 0)
})

test('medium leases coalesce, promote, respect their budget and invalidate on replacement', async () => {
  const h = harness({ endpoint: 'medium', maxEntries: 1 })
  const file = version => `/files/a/medium?v=${version}`
  const speculative = h.cache.acquire(file('v1'), 'prefetch')
  const visible = h.cache.acquire(file('v1'), 'visible')
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].promotions, 1)
  await h.respond(0)
  const oldUrl = await visible.ready
  assert.equal(await speculative.ready, oldUrl)
  speculative.release()
  const replacement = h.cache.acquire(file('v2'), 'visible')
  await visible.invalidated
  assert.equal(visible.url, null)
  assert.ok(h.revoked.includes(oldUrl))
  await h.respond(1)
  await replacement.ready
  replacement.release()
  assert.equal(h.cache.stats().residentEntries, 1)
  h.cache.clear()
  assert.equal(h.cache.stats().residentBytes, 0)
})

test('a released subscriber is rejected without cancelling another; last release cancels once', async () => {
  const h = harness()
  const first = h.cache.acquire(path('file'), 'prefetch')
  const second = h.cache.acquire(path('file'), 'prefetch')
  first.release()
  await assert.rejects(first.ready, { name: 'AbortError' })
  assert.equal(h.requests[0].cancels, 0)
  second.promote()
  assert.equal(h.requests[0].promotions, 1)
  second.release()
  second.release()
  await assert.rejects(second.ready, { name: 'AbortError' })
  assert.equal(h.requests[0].cancels, 1)
  await h.respond(0)
  assert.equal(h.created.length, 0)
  assert.equal(h.cache.stats().cancellations, 1)
})

test('bounds decoded reservations, protects pinned leases, and evicts least-recently used idle entries', async () => {
  const h = harness({ maxBytes: 860, maxEntries: 2 })
  const a = h.cache.acquire(path('a'), 'visible')
  const b = h.cache.acquire(path('b'), 'visible')
  await h.respond(0)
  await h.respond(1)
  const aUrl = await a.ready
  const bUrl = await b.ready
  assert.equal(h.cache.stats().residentBytes, 860)

  const c = h.cache.acquire(path('c'), 'visible')
  await h.respond(2)
  const cUrl = await c.ready
  assert.equal(h.images.length, 2, 'a fully pinned cache does not allocate another decoded handle')
  assert.equal(h.cache.stats().residentBytes, 860)
  assert.equal(h.cache.stats().admissionBypasses, 1)
  assert.deepEqual(h.revoked, [])
  c.release()
  assert.deepEqual(h.revoked, [cUrl])

  a.release()
  b.release()
  const recent = h.cache.acquire(path('a'), 'visible')
  assert.equal(recent.url, aUrl)
  recent.release()
  const d = h.cache.acquire(path('d'), 'visible')
  await h.respond(3)
  await d.ready
  assert.deepEqual(h.revoked, [cUrl, bUrl])
  assert.equal(h.cache.stats().evictions, 1)
  assert.equal(h.cache.stats().residentEntries, 2)
  assert.equal(h.cache.stats().residentBytes, 860)
  d.release()
  h.cache.clear()
})

test('reset during decode revokes immediately and a late completion cannot populate the new session', async () => {
  const h = harness()
  const old = h.cache.acquire(path('shared-id'), 'visible')
  const [oldImage] = await h.respond(0, { decode: false })
  const oldUrl = h.created[0].url
  assert.equal(h.cache.stats().residentBytes, 430, 'decode reserves pixels and blob bytes before awaiting')
  h.cache.clear()
  await assert.rejects(old.ready, { name: 'AbortError' })
  assert.equal(oldImage.src, '')
  assert.deepEqual(h.revoked, [oldUrl])
  assert.equal(h.cache.stats().residentBytes, 0)

  const current = h.cache.acquire(path('shared-id'), 'visible')
  await h.respond(1)
  const currentUrl = await current.ready
  oldImage.gate.resolve()
  await nextTurn()
  assert.equal(current.url, currentUrl)
  assert.deepEqual(h.revoked, [oldUrl])
  assert.equal(h.cache.stats().residentEntries, 1)
  current.release()
  h.cache.clear()
})

test('reset during header inspection prevents a late decode and resident write', async () => {
  const h = harness()
  const lease = h.cache.acquire(path('file'), 'visible')
  const blob = webpBlob(10, 10)
  const header = await blob.slice(0, 30).arrayBuffer()
  const gate = Promise.withResolvers()
  Object.defineProperty(blob, 'slice', { value: () => ({ arrayBuffer: () => gate.promise }) })
  h.requests[0].result.resolve(blob)
  await nextTurn()
  assert.equal(h.created.length, 1)
  h.cache.clear()
  await assert.rejects(lease.ready, { name: 'AbortError' })
  gate.resolve(header)
  await nextTurn()
  assert.equal(h.images.length, 0)
  assert.equal(h.cache.stats().residentEntries, 0)
  assert.deepEqual(h.revoked, [h.created[0].url])
})

test('a new revision cancels older work and late responses cannot replace it', async () => {
  const h = harness()
  const old = h.cache.acquire(path('file', 'old'), 'visible')
  const current = h.cache.acquire(path('file', 'new'), 'visible')
  await assert.rejects(old.ready, { name: 'AbortError' })
  assert.equal(h.requests[0].cancels, 1)
  await h.respond(1)
  const url = await current.ready
  await h.respond(0)
  assert.equal(h.created.length, 1)
  assert.equal(current.url, url)
  assert.equal(h.cache.stats().supersededEntries, 1)
  current.release()
  h.cache.clear()
})

test('file invalidation targets encoded ids, all variants and pending requests, not other files', async () => {
  const h = harness()
  const id = 'file / with %'
  const file = h.cache.acquire(path(id), 'visible')
  await h.respond(0)
  const url = await file.ready
  const unversioned = h.cache.acquire(`/files/${encodeURIComponent(id)}/thumbnail`, 'visible')
  const other = h.cache.acquire(path('other'), 'visible')
  await h.respond(2)
  const otherUrl = await other.ready
  h.cache.invalidate(id)
  await assert.rejects(unversioned.ready, { name: 'AbortError' })
  assert.equal(h.requests[1].cancels, 1)
  assert.equal(file.url, null)
  assert.equal(other.url, otherUrl)
  assert.deepEqual(h.revoked, [url])
  assert.equal(h.cache.stats().invalidatedEntries, 2)
  file.release()
  other.release()
  h.cache.clear()
})

test('an already-ready lease is notified on invalidation and its current URL is fenced', async () => {
  const h = harness()
  const displayed = h.cache.acquire(path('file'), 'visible')
  await h.respond(0)
  const oldUrl = await displayed.ready
  assert.equal(displayed.url, oldUrl)
  h.cache.invalidate('file')
  await displayed.invalidated
  assert.equal(displayed.url, null)
  assert.deepEqual(h.revoked, [oldUrl])
})

test('synchronous reset during scheduler startup rejects the lease and cancels the returned work', async () => {
  const result = Promise.withResolvers()
  let cancels = 0
  let cache
  const h = harness({
    schedule() {
      cache.clear()
      return { ready: result.promise, cancel() { cancels++ }, promote() {} }
    },
  })
  cache = h.cache
  const lease = cache.acquire(path('file'), 'visible')
  await assert.rejects(lease.ready, { name: 'AbortError' })
  await lease.invalidated
  assert.equal(cancels, 1)
  result.resolve(webpBlob(10, 10))
  await nextTurn()
  assert.equal(h.created.length, 0)
})

test('expired sessions bypass warm URLs but still coalesce new in-flight requests', async () => {
  const h = harness()
  const first = h.cache.acquire(path('file'), 'visible')
  await h.respond(0)
  const oldUrl = await first.ready
  first.release()
  h.setReusable(false)
  const refresh = h.cache.acquire(path('file'), 'visible')
  const concurrent = h.cache.acquire(path('file'), 'visible')
  assert.equal(refresh.url, null)
  assert.equal(h.requests.length, 2)
  assert.deepEqual(h.revoked, [oldUrl])
  h.setReusable(true)
  await h.respond(1)
  assert.equal(await refresh.ready, await concurrent.ready)
  assert.equal(h.cache.stats().sessionBypasses, 1)
  assert.equal(h.cache.stats().inflightJoins, 1)
  refresh.release()
  concurrent.release()
  h.cache.clear()
})

test('a session bypass never revokes a URL still leased by a displayed image', async () => {
  const h = harness()
  const displayed = h.cache.acquire(path('file'), 'visible')
  await h.respond(0)
  const oldUrl = await displayed.ready
  h.setReusable(false)
  const replacement = h.cache.acquire(path('file'), 'visible')
  assert.equal(h.requests.length, 2)
  assert.equal(displayed.url, oldUrl)
  assert.deepEqual(h.revoked, [])
  assert.equal(h.cache.stats().residentEntries, 0)
  displayed.release()
  assert.deepEqual(h.revoked, [oldUrl])
  await h.respond(1)
  await replacement.ready
  replacement.release()
  h.cache.clear()
})

test('charges decoded pixels as well as blob bytes and declines an unexpectedly large profile', async () => {
  const h = harness({ maxBytes: 1000 })
  const small = h.cache.acquire(path('small'), 'visible')
  const [image] = await h.respond(0, { decode: false, data: 'abc', width: 3, height: 5 })
  assert.equal(h.cache.stats().residentBytes, 93)
  image.naturalWidth = 3
  image.naturalHeight = 5
  image.gate.resolve()
  await small.ready
  assert.equal(h.cache.stats().residentBytes, 93)
  small.release()

  const large = h.cache.acquire(path('large'), 'visible')
  const oversizedImages = await h.respond(1, { width: 11 })
  assert.equal(oversizedImages.length, 0, 'out-of-profile images are never predecoded')
  const url = await large.ready
  assert.equal(h.cache.stats().residentBytes, 93)
  assert.equal(h.cache.stats().admissionBypasses, 1)
  large.release()
  assert.deepEqual(h.revoked, [url])
  h.cache.clear()
})

test('checks VP8, VP8L and extended dimensions before decoding and bypasses unknown headers', async () => {
  const h = harness()
  for (const [i, blob] of [simpleWebpBlob('VP8 ', 10, 10), simpleWebpBlob('VP8L', 10, 10), webpBlob(10, 10)].entries()) {
    const lease = h.cache.acquire(path(`format-${i}`), 'visible')
    h.requests[i].result.resolve(blob)
    await nextTurn()
    assert.ok(h.images[i])
    h.images[i].gate.resolve()
    await lease.ready
    lease.release()
  }
  assert.equal(h.cache.stats().residentEntries, 3)
  const unknown = h.cache.acquire(path('unknown'), 'visible')
  h.requests[3].result.resolve(new Blob(['unknown'], { type: 'image/webp' }))
  const url = await unknown.ready
  assert.equal(h.images.length, 3)
  assert.equal(h.cache.stats().admissionBypasses, 1)
  unknown.release()
  assert.deepEqual(h.revoked, [url])
  h.cache.clear()
})

test('face, unversioned, malformed and disabled-reuse requests are never retained', async () => {
  const h = harness()
  const paths = [
    '/system/ai/people/faces/face/thumbnail',
    '/files/file/thumbnail',
    '/files/file/thumbnail?',
    '/files/file/thumbnail?v=',
    '/files/file/thumbnail?v=one&v=two',
    '/files/file/thumbnail?v=one&extra=two',
    '/files/%ZZ/thumbnail?v=one',
    '/files//thumbnail?v=one',
    '/files/sub/file/thumbnail?v=one',
    '/files/file/medium?v=one',
    '/files/file/thumbnail/?v=one',
    '/files/file/%74humbnail?v=one',
    '/files/file/thumbnail?v=one#fragment',
    '/files/file#fragment/thumbnail?v=one',
  ]
  for (const requestPath of paths) {
    const start = h.requests.length
    const first = h.cache.acquire(requestPath, 'visible')
    const second = h.cache.acquire(requestPath, 'visible')
    assert.equal(h.requests.length, start + 2)
    await h.respond(start)
    await h.respond(start + 1)
    const urls = [await first.ready, await second.ready]
    first.release()
    second.release()
    assert.deepEqual(h.revoked.slice(-2), urls)
  }
  assert.equal(h.images.length, 0)
  assert.equal(h.cache.stats().residentEntries, 0)

  const disabled = harness({ reuse: false })
  const first = disabled.cache.acquire(path('file'), 'visible')
  const joined = disabled.cache.acquire(path('file'), 'visible')
  assert.equal(disabled.requests.length, 1, 'in-flight coalescing is still safe without reuse')
  await disabled.respond(0)
  const url = await first.ready
  assert.equal(await joined.ready, url)
  const remount = disabled.cache.acquire(path('file'), 'visible')
  assert.equal(disabled.requests.length, 2)
  await disabled.respond(1)
  await remount.ready
  first.release()
  assert.deepEqual(disabled.revoked, [])
  joined.release()
  assert.deepEqual(disabled.revoked, [url])
  remount.release()
  assert.equal(disabled.cache.stats().residentEntries, 0)
})

test('failed fetches and decodes do not poison later attempts', async () => {
  const h = harness()
  const fetchFailure = h.cache.acquire(path('file'), 'visible')
  h.requests[0].result.reject(new Error('network'))
  await assert.rejects(fetchFailure.ready, /network/)
  const decodeFailure = h.cache.acquire(path('file'), 'visible')
  const [badImage] = await h.respond(1, { decode: false })
  badImage.gate.reject(new Error('decode'))
  await assert.rejects(decodeFailure.ready, /decode/)
  assert.equal(h.cache.stats().residentBytes, 0)
  assert.deepEqual(h.revoked, [h.created[0].url])
  const good = h.cache.acquire(path('file'), 'visible')
  await h.respond(2)
  await good.ready
  assert.equal(h.cache.stats().failures, 2)
  assert.equal(h.cache.stats().decodeFailures, 1)
  good.release()
  h.cache.clear()
})

test('a decoded image inconsistent with its preflight dimensions is rejected and released', async () => {
  const h = harness()
  const lease = h.cache.acquire(path('file'), 'visible')
  const [image] = await h.respond(0, { decode: false })
  image.naturalWidth = 11
  image.gate.resolve()
  await assert.rejects(lease.ready, /Invalid thumbnail dimensions/)
  assert.equal(h.cache.stats().residentBytes, 0)
  assert.equal(h.cache.stats().decodeFailures, 1)
  assert.deepEqual(h.revoked, [h.created[0].url])
})

test('release before a warm result is delivered rejects that lease without evicting the resident', async () => {
  const h = harness()
  const first = h.cache.acquire(path('file'), 'visible')
  await h.respond(0)
  const url = await first.ready
  first.release()
  const warm = h.cache.acquire(path('file'), 'visible')
  assert.equal(warm.url, url)
  warm.release()
  await assert.rejects(warm.ready, { name: 'AbortError' })
  assert.equal(h.cache.stats().residentEntries, 1)
  h.cache.clear()
})

test('long scroll churn keeps the cache bounded and eventually revokes every URL', async () => {
  const h = harness()
  for (let i = 0; i < 250; i++) {
    const lease = h.cache.acquire(path(`file-${i}`), 'visible')
    await h.respond(i)
    await lease.ready
    lease.release()
    const stats = h.cache.stats()
    assert.ok(stats.residentBytes <= 1720)
    assert.ok(stats.residentEntries <= 4)
    assert.equal(stats.activeReferences, 0)
  }
  assert.equal(h.cache.stats().evictions, 246)
  h.cache.resetStats()
  assert.equal(h.cache.stats().evictions, 0)
  assert.equal(h.cache.stats().residentBytes, 1720)
  h.cache.clear()
  assert.equal(h.cache.stats().residentBytes, 0)
  assert.equal(h.revoked.length, 250)
  assert.equal(new Set(h.revoked).size, 250)
})
