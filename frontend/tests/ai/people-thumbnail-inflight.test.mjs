import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach, onTestFinished, test } from 'bun:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
process.env.NODE_ENV = 'development'
const { act, createElement } = await import('react')
const { createRoot } = await import('react-dom/client')

let vite
const jobs = () => globalThis.__peopleThumbnailJobs
const virtualSchedulerId = '\0people-test-thumbnail-queue'

beforeAll(async () => {
  globalThis.__peopleThumbnailJobs = []
  globalThis.__peopleSchedule = makeJob
  vite = await (await import('vite')).createServer({
    mode: 'ai',
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    plugins: [{
      name: 'controlled-thumbnail-scheduler',
      enforce: 'pre',
      resolveId(id) {
        if (id === './thumbnail-queue' || id === '@/lib/thumbnail-queue' || /\/lib\/thumbnail-queue(\.ts)?$/.test(id)) return virtualSchedulerId
        return null
      },
      load(id) {
        if (id !== virtualSchedulerId) return null
        return 'export function scheduleThumbnail(request) { return globalThis.__peopleSchedule(request) }'
      },
    }],
  })
})

afterAll(async () => {
  await vite?.close()
  delete globalThis.__peopleThumbnailJobs
  delete globalThis.__peopleSchedule
})

beforeEach(() => {
  jobs().length = 0
})

function installUrls() {
  const created = []
  const revoked = []
  const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  URL.createObjectURL = (blob) => {
    const url = `blob:face-${created.length + 1}-${blob.size}`
    created.push(url)
    return url
  }
  URL.revokeObjectURL = (url) => { revoked.push(url) }
  onTestFinished(() => {
    if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate)
    else delete URL.createObjectURL
    if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke)
    else delete URL.revokeObjectURL
  })
  return { created, revoked }
}

function deferredJob(job, blob = new Blob(['image-bytes'], { type: 'image/webp' })) {
  job.resolve(blob)
  return nextTurn()
}

const facePath = (id) => `/system/ai/people/faces/${encodeURIComponent(id)}/thumbnail`

async function peopleCache(sessionRef) {
  const { createThumbnailCache } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const { isFaceThumbnailPath } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  return createThumbnailCache({
    schedule: makeJob,
    reuse: false,
    canReuse: () => false,
    joinInflight: isFaceThumbnailPath,
    sessionId: sessionRef,
    maxBytes: 0,
    maxEntries: 0,
  })
}

function makeJob({ path, priority, readyOnly } = {}) {
  let resolve, reject
  const ready = new Promise((res, rej) => { resolve = res; reject = rej })
  void ready.catch(() => undefined)
  const job = {
    path, priority, readyOnly, ready, cancelled: 0, promoted: 0,
    resolve: value => resolve(value), reject: error => reject(error),
    cancel() { job.cancelled += 1; reject(new DOMException('cancelled', 'AbortError')) },
    promote() { job.promoted += 1; job.priority = 'visible' },
  }
  jobs().push(job)
  return job
}

test('versioned face crops share work and remain reusable only in their session', async () => {
  const { createThumbnailCache } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  let session = 'first'
  const cache = createThumbnailCache({
    schedule: makeJob, endpoint: 'face', reuse: true, canReuse: () => true,
    sessionId: () => session, profileEdge: 192, maxEntries: 100,
    createUrl: () => 'blob:face', revokeUrl: () => {},
    createImage: () => ({ src: '', naturalWidth: 192, naturalHeight: 192, decode: async () => {}, removeAttribute: () => {} }),
  })
  const path = facePath('a'.repeat(64))
  const first = cache.acquire(path, 'prefetch')
  const joined = cache.acquire(path, 'visible')
  const other = cache.acquire(facePath('b'.repeat(64)), 'visible')
  assert.equal(jobs().length, 2)
  assert.equal(jobs()[0].promoted, 1)
  const header = Buffer.from('524946461600000057454250565038580a00000000000000bf0000bf0000', 'hex')
  jobs()[0].resolve(new Blob([header], { type: 'image/webp' }))
  await first.ready
  await joined.ready
  first.release()
  joined.release()
  assert.equal(cache.hasReady(path), true)
  const revisit = cache.acquire(path, 'visible')
  assert.equal(jobs().length, 2)
  revisit.release()
  session = 'second'
  assert.equal(cache.hasReady(path), false)
  const next = cache.acquire(path, 'visible')
  assert.equal(jobs().length, 3)
  next.release()
  session = null
  const anonymous = cache.acquire(path, 'visible')
  const anonymousAgain = cache.acquire(path, 'visible')
  assert.equal(jobs().length, 5)
  assert.equal(cache.hasReady(path), false)
  anonymous.release()
  anonymousAgain.release()
  other.release()
  cache.clear()
})

test('in-flight joining predicate accepts only exact People face thumbnail paths', async () => {
  const { isFaceThumbnailPath } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const { faceThumbnailPath } = await vite.ssrLoadModule('/src/modules/ai/people/people-paths.ts')
  assert.equal(isFaceThumbnailPath(facePath('face-1')), true)
  assert.equal(isFaceThumbnailPath(facePath('face/1')), true)
  for (const id of ['face-1', 'face/1', 'id with spaces', 'caf\u00e9?#']) {
    assert.equal(isFaceThumbnailPath(faceThumbnailPath({ id })), true, id)
    assert.equal(isFaceThumbnailPath(faceThumbnailPath({ id, ignored: true })), true, `${id} ignored`)
  }
  for (const bad of [
    '/system/ai/people/faces//thumbnail',
    '/system/ai/people/faces/a/b/thumbnail',
    `${facePath('a')}?v=1`,
    `${facePath('a')}?ignored=0`,
    `${facePath('a')}?ignored=1&extra=1`,
    `${facePath('a')}#x`,
    '/system/ai/people/faces/a/thumbnail/extra',
    '/system/ai/people/faces?offset=0',
    '/files/file-1/thumbnail?v=1',
    '/files/file-1/thumbnail',
  ]) {
    assert.equal(isFaceThumbnailPath(bad), false, bad)
  }
})

test('normal and ignored face thumbnail variants keep separate in-flight cache entries', async () => {
  const cache = await peopleCache(() => 'session-one')
  const normalPath = facePath('face-variant')
  const ignoredPath = `${normalPath}?ignored=1`
  const normal = cache.acquire(normalPath, 'visible')
  const ignored = cache.acquire(ignoredPath, 'visible')
  const ignoredJoin = cache.acquire(ignoredPath, 'visible')
  assert.equal(jobs().length, 2)
  assert.equal(jobs()[0].path, normalPath)
  assert.equal(jobs()[1].path, ignoredPath)
  await deferredJob(jobs()[0])
  await deferredJob(jobs()[1], new Blob(['ignored-crop'], { type: 'image/webp' }))
  assert.equal(typeof (await normal.ready), 'string')
  assert.equal(typeof (await ignored.ready), 'string')
  assert.equal(typeof (await ignoredJoin.ready), 'string')
  normal.release()
  ignored.release()
  ignoredJoin.release()
  cache.clear()
})

test('only canonical People covers ask the scheduler for a ready-only probe', async () => {
  const { createThumbnailCache, isFaceThumbnailPath } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const requests = []
  const cache = createThumbnailCache({
    schedule({ path, priority, readyOnly }) {
      const ready = new Promise(() => {})
      requests.push({ path, priority, readyOnly: readyOnly === true })
      return { ready, cancel() {}, promote() {} }
    },
    endpoint: 'face', reuse: false, canReuse: () => false,
    joinInflight: isFaceThumbnailPath, maxBytes: 0, maxEntries: 0,
  })
  const canonical = facePath('a'.repeat(64))
  const cover = cache.acquire(canonical, 'visible')
  const ignored = cache.acquire(`${canonical}?ignored=1`, 'visible')
  const frame = cache.acquire(`${canonical}?frame=4`, 'visible')
  const malformed = cache.acquire(facePath('face-9'), 'visible')
  assert.deepEqual(requests.map(({ path, readyOnly }) => ({ path, readyOnly })), [
    { path: canonical, readyOnly: true },
    { path: `${canonical}?ignored=1`, readyOnly: false },
    { path: `${canonical}?frame=4`, readyOnly: false },
    { path: facePath('face-9'), readyOnly: false },
  ])
  cover.release()
  ignored.release()
  frame.release()
  malformed.release()
  cache.clear()
})

test('unversioned requests coalesce only while in flight', async () => {
  const { created, revoked } = installUrls()
  const cache = await peopleCache(() => 'session-a')
  onTestFinished(() => cache.clear())

  const first = cache.acquire(facePath('cover-1'), 'visible')
  const joined = cache.acquire(facePath('cover-1'), 'visible')
  const other = cache.acquire(facePath('cover-2'), 'prefetch')
  assert.equal(jobs().length, 2, 'same path joins in flight; different face gets own request')
  assert.equal(cache.stats().inflightJoins, 1)

  const promoted = cache.acquire(facePath('cover-2'), 'visible')
  assert.equal(jobs().length, 2)
  assert.equal(jobs()[1].promoted, 1, 'visible joiner promotes prefetch job')

  await deferredJob(jobs()[0], new Blob(['first'], { type: 'image/webp' }))
  const firstUrl = await first.ready
  assert.equal(await joined.ready, firstUrl, 'joined leases share the fetched blob URL')

  const revisit = cache.acquire(facePath('cover-1'), 'visible')
  assert.equal(jobs().length, 3, 'mount after settle starts a fresh HTTP request')
  assert.notEqual(first.url, null)
  first.release()
  joined.release()
  assert.deepEqual(revoked, [firstUrl], 'first generation URL revoked once its own last lease released')
  await deferredJob(jobs()[2], new Blob(['second'], { type: 'image/webp' }))
  const secondUrl = await revisit.ready
  assert.notEqual(secondUrl, firstUrl)
  assert.equal(revisit.url, secondUrl, 'revisit URL unaffected by first generation release')

  await deferredJob(jobs()[1])
  await promoted.ready
  promoted.release()
  other.release()
  assert.equal(revoked.length, 2)
  revisit.release()
  assert.equal(cache.stats().residentEntries, 0)
  assert.equal(cache.stats().residentBytes, 0)
  assert.equal(cache.stats().activeEntries, 0)
  assert.equal(revoked.length, 3, 'every generation blob URL revoked once its own leases release')
  assert.equal(created.length, 3)
})

test('lease release cancels only when last subscriber leaves and a failure clears the in-flight slot', async () => {
  installUrls()
  const cache = await peopleCache(() => 'session-a')
  onTestFinished(() => cache.clear())

  const a = cache.acquire(facePath('same'), 'visible')
  const b = cache.acquire(facePath('same'), 'visible')
  const aRejection = assert.rejects(a.ready, (error) => error?.name === 'AbortError')
  a.release()
  await aRejection
  assert.equal(jobs()[0].cancelled, 0, 'releasing one subscriber keeps shared request alive')
  assert.equal(cache.stats().activeReferences, 1)

  await deferredJob(jobs()[0])
  await b.ready
  b.release()
  assert.equal(cache.stats().activeEntries, 0)

  const failing1 = cache.acquire(facePath('retry'), 'visible')
  const failing2 = cache.acquire(facePath('retry'), 'visible')
  const checks = Promise.all([
    assert.rejects(failing1.ready, /denied/),
    assert.rejects(failing2.ready, /denied/),
  ])
  jobs()[1].reject(new Error('denied'))
  await checks
  assert.equal(cache.stats().activeEntries, 0)
  const retry = cache.acquire(facePath('retry'), 'visible')
  assert.equal(jobs().length, 3, 'failed in-flight slot removed so retry starts fresh request')
  retry.release()
  assert.equal(jobs()[2].cancelled, 1)

  const last1 = cache.acquire(facePath('abort'), 'visible')
  const last2 = cache.acquire(facePath('abort'), 'visible')
  const rejections = Promise.all([
    assert.rejects(last1.ready, (error) => error?.name === 'AbortError'),
    assert.rejects(last2.ready, (error) => error?.name === 'AbortError'),
  ])
  last1.release()
  last2.release()
  await rejections
  assert.equal(jobs()[3].cancelled, 1, 'last release aborts underlying job exactly once')
})

test('in-flight joining is isolated by session and clear invalidates active leases', async () => {
  installUrls()
  let sessionId = 'owner-a-session'
  const cache = await peopleCache(() => sessionId)
  onTestFinished(() => cache.clear())

  const leaseA = cache.acquire(facePath('shared-face'), 'visible')
  sessionId = 'owner-b-session'
  const leaseB = cache.acquire(facePath('shared-face'), 'visible')
  assert.equal(jobs().length, 2, 'different session cannot join another session in-flight job')

  const invalidatedA = leaseA.invalidated
  cache.clear()
  await invalidatedA
  assert.equal(jobs()[0].cancelled, 1)
  assert.equal(jobs()[1].cancelled, 1, 'clear cancels all active session entries')
  await assert.rejects(leaseA.ready)
  await assert.rejects(leaseB.ready)

  sessionId = null
  const anonymous1 = cache.acquire(facePath('anon'), 'visible')
  const anonymous2 = cache.acquire(facePath('anon'), 'visible')
  assert.equal(jobs().length, 4, 'missing session id never coalesces requests')
  anonymous1.release()
  anonymous2.release()
})

test('session change without clear or storage event before fetch settles blocks stale crop delivery and spares new-session entries', async () => {
  const { created, revoked } = installUrls()
  let sessionId = 'session-a'
  const cache = await peopleCache(() => sessionId)
  onTestFinished(() => cache.clear())

  const stale = cache.acquire(facePath('shared-face'), 'visible')
  sessionId = 'session-b'
  const current = cache.acquire(facePath('shared-face'), 'visible')
  assert.equal(jobs().length, 2, 'new session starts its own fetch even before old fetch settles')

  const invalidated = stale.invalidated
  jobs()[0].resolve(new Blob(['old-owner-crop'], { type: 'image/webp' }))
  await nextTurn()
  await invalidated
  await assert.rejects(stale.ready, (error) => error?.name === 'AbortError')
  assert.equal(created.length, 0, 'stale session blob never creates a published object URL')
  assert.deepEqual(revoked, [])
  assert.equal(jobs()[1].cancelled, 0, 'old-session disposal does not cancel new-session job')

  await deferredJob(jobs()[1], new Blob(['new-owner-crop'], { type: 'image/webp' }))
  const currentUrl = await current.ready
  assert.equal(created.length, 1)
  current.release()
  assert.deepEqual(revoked, [currentUrl])

  sessionId = 'session-b'
  const beforeLogout = cache.acquire(facePath('logout-face'), 'visible')
  sessionId = null
  jobs()[2].resolve(new Blob(['logout-crop'], { type: 'image/webp' }))
  await nextTurn()
  await assert.rejects(beforeLogout.ready, (error) => error?.name === 'AbortError')
  assert.equal(created.length, 1, 'session cleared to null before settle also blocks old fetch bytes')

  const other = await peopleCache(() => 'session-b')
  onTestFinished(() => other.clear())
  const freshAfterMismatch = other.acquire(facePath('shared-face'), 'visible')
  assert.equal(jobs().length, 4)
  await deferredJob(jobs()[3])
  await freshAfterMismatch.ready
  freshAfterMismatch.release()
})

test('default Gallery cache without joinInflight is not affected by session recheck on fetch completion', async () => {
  installUrls()
  let sessionId = 'gallery-a'
  const { createThumbnailCache } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const galleryCache = createThumbnailCache({
    schedule: makeJob,
    reuse: false,
    canReuse: () => false,
    sessionId: () => sessionId,
  })
  onTestFinished(() => galleryCache.clear())
  const lease = galleryCache.acquire('/files/photo/thumbnail', 'visible')
  sessionId = 'gallery-b'
  jobs()[0].resolve(new Blob(['file-thumb'], { type: 'image/webp' }))
  await deferredJob(jobs()[0])
  assert.equal(typeof (await lease.ready), 'string')
  lease.release()
})

test('session watcher, library invalidation and People thumbnails wire joining with fresh display authorization', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://9drive.test/' })
  const { window } = dom
  const store = new Map([['9drive.sessionId', 'session-one']])
  const storage = {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: key => store.delete(key),
  }
  const saved = {}
  for (const key of ['window', 'document', 'localStorage', 'IS_REACT_ACT_ENVIRONMENT', 'HTMLElement', 'HTMLImageElement']) {
    saved[key] = Object.getOwnPropertyDescriptor(globalThis, key)
  }
  const revoked = []
  const originalCreate = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
  const originalRevoke = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
  let counter = 0
  URL.createObjectURL = () => `blob:mount-${++counter}`
  URL.revokeObjectURL = url => { revoked.push(url) }
  window.HTMLImageElement.prototype.decode = () => Promise.resolve()

  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: window.document })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage })
  Object.defineProperty(globalThis, 'HTMLElement', { configurable: true, value: window.HTMLElement })
  Object.defineProperty(globalThis, 'HTMLImageElement', { configurable: true, value: window.HTMLImageElement })
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const { default: Thumbnail } = await vite.ssrLoadModule('/src/modules/ai/people/thumbnail.tsx')
  const { PrivateThumbnail } = await vite.ssrLoadModule('/src/components/ui/private-thumbnail.tsx')
  const { acquirePeopleThumbnail } = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const auth = await vite.ssrLoadModule('/src/lib/auth.ts')
  const { watchThumbnailSession, discardThumbnails } = await vite.ssrLoadModule('/src/lib/thumbnail-session.ts')
  const stopSession = watchThumbnailSession()

  onTestFinished(async () => {
    await act(async () => root.unmount())
    stopSession()
    if (originalCreate) Object.defineProperty(URL, 'createObjectURL', originalCreate)
    if (originalRevoke) Object.defineProperty(URL, 'revokeObjectURL', originalRevoke)
    for (const [key, descriptor] of Object.entries(saved)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete globalThis[key]
    }
    window.close()
  })

  const host = window.document.getElementById('root')
  const root = createRoot(host)

  const covers = [createElement(Thumbnail, { key: 'a', id: 'face-9', alt: 'Cover A' }), createElement(Thumbnail, { key: 'b', id: 'face-9', alt: 'Cover B' })]
  await act(async () => { root.render(createElement('div', null, ...covers)) })
  assert.equal(jobs().length, 1, 'covers sharing a face path issue one HTTP request')

  await act(async () => {
    jobs()[0].resolve(new Blob(['crop-bytes'], { type: 'image/webp' }))
    await nextTurn()
  })
  const imgs = [...host.querySelectorAll('img')]
  assert.equal(imgs.length, 2)
  assert.equal(imgs[0].getAttribute('src'), 'blob:mount-1')
  assert.equal(imgs[1].getAttribute('src'), 'blob:mount-1')
  assert.equal(imgs[0].closest('.private-thumbnail').dataset.ready, 'true')

  await act(async () => { root.render(createElement('div', null, covers[0])) })
  assert.deepEqual(revoked, [], 'URL stays alive while one joined tile still displays it')
  await act(async () => { root.render(createElement('div')) })
  assert.deepEqual(revoked, ['blob:mount-1'], 'URL revoked when last tile unmounts')

  await act(async () => { root.render(createElement('div', null, createElement(Thumbnail, { id: 'face-9', alt: 'Remount' }))) })
  assert.equal(jobs().length, 2, 'remount fetches fresh instead of reusing resident crop bytes')
  await act(async () => {
    jobs()[1].resolve(new Blob(['crop-again'], { type: 'image/webp' }))
    await nextTurn()
  })
  const lease = acquirePeopleThumbnail(facePath('face-9'), 'visible')
  assert.equal(jobs().length, 3, 'already ready tile entry is not joined by another consumer')
  lease.release()
  await act(async () => { root.render(createElement('div')) })

  const ignoredTile = createElement(Thumbnail, { id: 'face-9', alt: 'Ignored face thumbnail', ignored: true })
  await act(async () => { root.render(ignoredTile) })
  assert.equal(jobs().at(-1).path, `${facePath('face-9')}?ignored=1`)
  await act(async () => {
    jobs().at(-1).resolve(new Blob(['ignored-crop'], { type: 'image/webp' }))
    await nextTurn()
  })
  assert.equal(host.querySelector('img')?.alt, 'Ignored face thumbnail')
  await act(async () => { root.render(null) })

  const claims = Buffer.from(JSON.stringify({ sub: 'owner', exp: Date.now() / 1000 + 300 })).toString('base64url')
  auth.setAuthSession({ accessToken: `test.${claims}.test`, sessionId: 'active', user: { id: 'owner', role: 'admin' } })
  const id = 'a'.repeat(64)
  const tile = createElement(Thumbnail, { id, alt: 'Versioned face' })
  const priorImage = Object.getOwnPropertyDescriptor(globalThis, 'Image')
  Object.defineProperty(window.HTMLImageElement.prototype, 'naturalWidth', { value: 192 })
  Object.defineProperty(window.HTMLImageElement.prototype, 'naturalHeight', { value: 192 })
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: window.Image })
  onTestFinished(() => {
    if (priorImage) Object.defineProperty(globalThis, 'Image', priorImage)
    else delete globalThis.Image
  })
  await act(async () => { root.render(tile) })
  const count = jobs().length
  await act(async () => {
    const header = Buffer.from('524946461600000057454250565038580a00000000000000bf0000bf0000', 'hex')
    jobs().at(-1).resolve(new Blob([header], { type: 'image/webp' }))
    await nextTurn()
  })
  const url = host.querySelector('img').getAttribute('src')
  await act(async () => { root.render(null) })
  await act(async () => { root.render(tile) })
  assert.equal(jobs().length, count, 'returning to the same observation skips HTTP')
  assert.equal(host.querySelector('img').getAttribute('src'), url)
  await act(async () => { root.render(null) })
  discardThumbnails(['changed-file'])
  assert.ok(revoked.includes(url))

  const inFlightLease = acquirePeopleThumbnail(facePath('session-switch'), 'visible')
  const sessionJob = jobs().at(-1)
  const invalidatedPromise = inFlightLease.invalidated
  await act(async () => {
    auth.setAuthSession({ accessToken: 'token', sessionId: 'session-two', user: { id: 'u2', role: 'user' } })
    await nextTurn()
  })
  await invalidatedPromise
  assert.ok(sessionJob.cancelled >= 1, 'session change aborts in-flight People thumbnail jobs')

  const libraryLease = acquirePeopleThumbnail(facePath('library-change'), 'visible')
  const libraryJob = jobs().at(-1)
  const libraryInvalidated = libraryLease.invalidated
  discardThumbnails(['some-file'])
  await libraryInvalidated
  assert.ok(libraryJob.cancelled >= 1, 'library invalidation also clears People in-flight cache')

  const plainGallery = createElement(PrivateThumbnail, { path: '/files/pic/thumbnail?v=1', alt: 'Pic', fallback: createElement('span', null, 'missing') })
  await act(async () => { root.render(plainGallery) })
  assert.equal(jobs().at(-1).path, '/files/pic/thumbnail?v=1', 'PrivateThumbnail without override keeps default Gallery cache path')
})
