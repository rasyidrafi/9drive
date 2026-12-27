import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  buildGalleryFeedPath,
  createGalleryFeedController,
  GALLERY_FEED_PAGE_SIZE,
  GALLERY_REFRESH_MAX_ITEMS,
  GALLERY_REFRESH_MAX_PAGES,
  galleryFeedKey,
  galleryFeedReducer,
  initialGalleryFeedState,
  mergeGalleryPage,
  normalizeGalleryFeedParams,
  subscribeToUploadCompleted,
} from '../src/lib/gallery-feed.ts'

const file = (id, extra = {}) => ({ id: String(id), name: `${id}.jpg`, mimeType: 'image/jpeg', createdAt: '2026-01-01T12:00:00Z', ...extra })
const base = { kind: 'all', order: 'desc', q: '', starred: false }
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function scriptedFeed(...responses) {
  const requests = []
  const feed = createGalleryFeedController({
    initialParams: base,
    fetchPage: async (path, signal) => {
      requests.push({ params: new URL(path, 'https://example.test').searchParams, signal })
      const response = responses.shift()
      if (response instanceof Error) throw response
      return response
    },
  })
  return { feed, requests, cursors: () => requests.map(({ params }) => params.get('cursor')) }
}

function manualScheduler() {
  let nextId = 1
  const timers = new Map()
  return {
    setTimeout(fn) { const id = nextId++; timers.set(id, fn); return id },
    clearTimeout(id) { timers.delete(id) },
    flush() { const pending = [...timers.values()]; timers.clear(); pending.forEach((fn) => fn()) },
    get pending() { return timers.size },
  }
}

test('builds the /gallery path with limit, cursor, filters and tzOffset (starred omitted when false)', () => {
  const path = buildGalleryFeedPath({ kind: 'photo', order: 'asc', q: ' beach ', starred: true, albumId: ' a1 ' }, { cursor: 'cur/+1', tzOffset: -330 })
  assert.equal(path, `/gallery?${new URLSearchParams({ limit: '60', cursor: 'cur/+1', kind: 'photo', order: 'asc', q: 'beach', starred: '1', albumId: 'a1', tzOffset: '-330' })}`)
  const url = new URL(path, 'https://example.test')
  assert.equal(url.searchParams.get('limit'), '60')
  assert.equal(url.searchParams.get('cursor'), 'cur/+1')
  assert.equal(url.searchParams.get('starred'), '1')
  const plain = new URL(buildGalleryFeedPath({ ...base }, { cursor: null, tzOffset: 0 }), 'https://example.test')
  assert.equal(plain.searchParams.has('starred'), false)
  assert.equal(plain.searchParams.has('cursor'), false)
  assert.equal(plain.searchParams.has('q'), false)
  assert.equal(plain.searchParams.has('albumId'), false)
  assert.equal(plain.searchParams.get('tzOffset'), '0')
  assert.equal(plain.searchParams.get('kind'), 'all')
  assert.equal(plain.searchParams.get('order'), 'desc')
})

test('normalizes params so equivalent filters share one key', () => {
  assert.equal(galleryFeedKey({ ...base, q: '  cats  ' }), galleryFeedKey({ ...base, q: 'cats' }))
  assert.equal(galleryFeedKey({ ...base, albumId: undefined }), galleryFeedKey({ ...base, albumId: '  ' }))
  assert.notEqual(galleryFeedKey({ ...base, starred: false }), galleryFeedKey({ ...base, starred: true }))
  assert.deepEqual(normalizeGalleryFeedParams({ kind: 'photo', order: 'asc', q: ' x ', starred: true, albumId: ' a ' }),
    { kind: 'photo', order: 'asc', q: 'x', starred: true, albumId: 'a' })
})

test('merge dedupes by id and a first page replaces loaded items', () => {
  assert.deepEqual(mergeGalleryPage([file(1)], { incoming: [file(1), file(2)], mode: 'more' }).map((f) => f.id), ['1', '2'])
  assert.deepEqual(mergeGalleryPage([file(1), file(2)], { incoming: [file(2)], mode: 'first' }).map((f) => f.id), ['2'])
  assert.deepEqual(mergeGalleryPage([file(1)], { incoming: [file(1), file(1, { name: 'dup.jpg' })], mode: 'more' }).map((f) => f.name), ['1.jpg'])
})

test('reducer preserves loaded files and cursor on failure; rejects duplicate loadMore starts', () => {
  let state = galleryFeedReducer(initialGalleryFeedState(), { type: 'success', mode: 'first', files: [file(1)], nextCursor: 'c1' })
  state = galleryFeedReducer(state, { type: 'failure', mode: 'first', error: 'boom' })
  assert.deepEqual(state.files.map((f) => f.id), ['1'])
  assert.equal(state.nextCursor, 'c1')
  assert.equal(state.loading, false)
  assert.equal(state.error, 'boom')
  const started = galleryFeedReducer(state, { type: 'start', mode: 'more' })
  assert.equal(started.loadingMore, true)
  assert.equal(started.error, null)
  assert.equal(galleryFeedReducer(started, { type: 'start', mode: 'more' }), started)
  const noCursor = galleryFeedReducer(initialGalleryFeedState(), { type: 'start', mode: 'more' })
  assert.equal(noCursor.loadingMore, false)
})

test('controller paginates with cursors and de-dupes overlapping pages', async () => {
  const fetchPage = async (path) => {
    const cursor = new URL(path, 'https://example.test').searchParams.get('cursor')
    if (!cursor) return { files: [file(1), file(2)], nextCursor: 'c1' }
    if (cursor === 'c1') return { files: [file(2), file(3)], nextCursor: 'c2' }
    return { files: [file(4)], nextCursor: null }
  }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler: manualScheduler(), getTzOffset: () => 60 })
  await c.start()
  assert.deepEqual(c.getState().files.map((f) => f.id), ['1', '2'])
  assert.equal(c.getState().hasMore, true)
  await c.loadMore()
  await c.loadMore()
  assert.deepEqual(c.getState().files.map((f) => f.id), ['1', '2', '3', '4'])
  assert.equal(c.getState().hasMore, false)
  assert.equal(c.getState().loadingMore, false)
  c.destroy()
})

test('returning to a gallery tab restores its pages and cursor until refresh', async () => {
  const { feed, requests } = scriptedFeed(
    { files: [file(1)], nextCursor: 'second' }, { files: [file(2)], nextCursor: 'third' },
    { files: [file(3)], nextCursor: null }, { files: [file(4)], nextCursor: null },
    { files: [file(5)], nextCursor: null },
  )
  const videos = { ...base, kind: 'video' }
  const allKey = galleryFeedKey(normalizeGalleryFeedParams(base))
  const videoKey = galleryFeedKey(normalizeGalleryFeedParams(videos))
  assert.equal(feed.getState().paramsKey, allKey)
  await feed.start()
  await feed.loadMore()
  const switching = feed.setParams(videos)
  assert.equal(feed.getState().paramsKey, videoKey)
  assert.deepEqual(feed.getState().files, [])
  await switching
  await feed.setParams(base)
  assert.equal(requests.length, 3)
  assert.equal(feed.getState().paramsKey, allKey)
  assert.deepEqual(feed.getState().files.map(item => item.id), ['1', '2'])
  assert.equal(feed.getState().nextCursor, 'third')
  await feed.reload()
  await feed.setParams(videos)
  assert.equal(requests.length, 5)
  assert.equal(feed.getState().files[0].id, '5')
})

test('duplicate loadMore while one is in flight never fires a second request', async () => {
  let calls = 0
  const gate = Promise.withResolvers()
  const fetchPage = async (path) => {
    calls++
    const cursor = new URL(path, 'https://example.test').searchParams.get('cursor')
    if (!cursor) return { files: [file(1)], nextCursor: 'c1' }
    await gate.promise
    return { files: [file(2)], nextCursor: null }
  }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler: manualScheduler(), getTzOffset: () => 0 })
  await c.start()
  const first = c.loadMore()
  void c.loadMore()
  void c.loadMore()
  assert.equal(calls, 2)
  gate.resolve()
  await first
  assert.deepEqual(c.getState().files.map((f) => f.id), ['1', '2'])
  c.destroy()
})

test('failed first and later pages preserve loaded items; loadMore can retry the same cursor', async () => {
  let attempt = 0
  const fetchPage = async (path) => {
    attempt++
    const cursor = new URL(path, 'https://example.test').searchParams.get('cursor')
    if (!cursor) return { files: [file(1)], nextCursor: 'c1' }
    if (attempt === 2) throw new Error('network down')
    return { files: [file(2)], nextCursor: null }
  }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler: manualScheduler(), getTzOffset: () => 0 })
  await c.start()
  await c.loadMore()
  assert.equal(c.getState().error, 'network down')
  assert.deepEqual(c.getState().files.map((f) => f.id), ['1'])
  assert.equal(c.getState().hasMore, true)
  await c.loadMore()
  assert.equal(c.getState().error, null)
  assert.deepEqual(c.getState().files.map((f) => f.id), ['1', '2'])
  c.destroy()
})

test('a stale response cannot overwrite newer results and its signal is aborted', async () => {
  const signals = []
  const gates = new Map()
  const fetchPage = (path, signal) => {
    signals.push(signal)
    const q = new URL(path, 'https://example.test').searchParams.get('q') || ''
    const gate = Promise.withResolvers()
    gates.set(q, gate)
    return gate.promise
  }
  const c = createGalleryFeedController({ fetchPage, initialParams: { ...base, q: 'old' }, scheduler: manualScheduler(), getTzOffset: () => 0 })
  const oldRun = c.start()
  const newer = c.setParams({ ...base, q: 'new', kind: 'photo' })
  gates.get('new').resolve({ files: [file('new')], nextCursor: null })
  await newer
  assert.equal(signals[0].aborted, true)
  gates.get('old').resolve({ files: [file('old')], nextCursor: 'stale' })
  await oldRun
  assert.deepEqual(c.getState().files.map((f) => f.id), ['new'])
  assert.equal(c.getState().hasMore, false)
  c.destroy()
})

test('only q changes are debounced: rapid keystrokes collapse into one fetch', async () => {
  const scheduler = manualScheduler()
  const seen = []
  const fetchPage = async (path) => { seen.push(path); return { files: [file(1)], nextCursor: null } }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler, getTzOffset: () => 0 })
  await c.start()
  seen.length = 0
  void c.setParams({ ...base, q: 'a' })
  void c.setParams({ ...base, q: 'ab' })
  void c.setParams({ ...base, q: 'abc' })
  assert.equal(seen.length, 0)
  assert.equal(scheduler.pending, 1)
  scheduler.flush()
  await tick()
  assert.equal(seen.length, 1)
  assert.equal(new URL(seen[0], 'https://example.test').searchParams.get('q'), 'abc')
  assert.equal(c.getState().loading, false)
  c.destroy()
})

test('kind/order/starred/albumId changes fetch immediately without debounce', async () => {
  const scheduler = manualScheduler()
  const seen = []
  const fetchPage = async (path) => { seen.push(path); return { files: [], nextCursor: null } }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler, getTzOffset: () => 0 })
  await c.start()
  seen.length = 0
  await c.setParams({ ...base, kind: 'video' })
  assert.equal(seen.length, 1)
  assert.equal(scheduler.pending, 0)
  await c.setParams({ ...base, kind: 'video', starred: true, albumId: 'a9', order: 'asc' })
  assert.equal(seen.length, 2)
  const url = new URL(seen[1], 'https://example.test')
  assert.equal(url.searchParams.get('starred'), '1')
  assert.equal(url.searchParams.get('albumId'), 'a9')
  assert.equal(url.searchParams.get('order'), 'asc')
  c.destroy()
})

test('reload refetches the first page, coalesces duplicates, and aborts in-flight requests', async () => {
  let calls = 0
  let gate = null
  const fetchPage = async (path) => {
    calls++
    const cursor = new URL(path, 'https://example.test').searchParams.get('cursor')
    if (cursor) return { files: [file(2)], nextCursor: null }
    if (calls === 2) { gate = Promise.withResolvers(); await gate.promise }
    return { files: [file(calls === 1 ? 1 : 3)], nextCursor: 'c1' }
  }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler: manualScheduler(), getTzOffset: () => 0 })
  await c.start()
  const reloading = c.reload()
  const duplicate = c.reload()
  assert.equal(duplicate, reloading)
  gate.resolve()
  await reloading
  assert.deepEqual(c.getState().files.map((f) => f.id), ['3'])
  assert.equal(c.getState().hasMore, true)
  c.destroy()
})

test('reload reaches a tail displaced by an insertion and commits all fresh pages together', async () => {
  const gate = Promise.withResolvers()
  const at = (id, extra) => file(id, { galleryAt: '2026-01-01T12:00:00Z', ...extra })
  const { feed, cursors } = scriptedFeed(
    { files: [at(6), at(5)], nextCursor: 'old-1' },
    { files: [at(4), at(3)], nextCursor: 'old-2' },
    { files: [at(7), at(6)], nextCursor: 'fresh-1' },
    gate.promise,
    { files: [at(4), at(3, { starred: true }), at(2)], nextCursor: 'fresh-3' },
    { files: [at(1)], nextCursor: null },
  )
  await feed.start()
  await feed.loadMore()
  const oldFiles = feed.getState().files
  const replacements = []
  feed.subscribe(({ files }) => { if (files !== oldFiles) replacements.push(files) })

  const reload = feed.reload()
  await tick()
  assert.deepEqual(cursors(), [null, 'old-1', null, 'fresh-1'])
  assert.equal(feed.getState().files, oldFiles)
  assert.equal(feed.getState().nextCursor, 'old-2')
  assert.equal(feed.getState().loading, true)
  assert.equal(feed.reload(), reload)
  await feed.loadMore()
  gate.resolve({ files: [at(5), at(4)], nextCursor: 'fresh-2' })
  await reload

  assert.equal(replacements.length, 1)
  assert.deepEqual(feed.getState().files.map((file) => file.id), ['7', '6', '5', '4', '3', '2'])
  assert.equal(feed.getState().files.find((file) => file.id === '3').starred, true)
  await feed.loadMore()
  assert.deepEqual(cursors(), [null, 'old-1', null, 'fresh-1', 'fresh-2', 'fresh-3'])
  assert.equal(feed.getState().files.at(-1).id, '1')
  feed.destroy()
})

test('reload fills the prior depth without requiring the old tail to still match', async () => {
  const at = (id) => file(id, { galleryAt: `2026-01-0${id}T12:00:00Z` })
  const { feed, cursors } = scriptedFeed(
    { files: [at(6), at(5)], nextCursor: 'old' },
    { files: [at(4), at(3)], nextCursor: null },
    { files: [at(6), at(5)], nextCursor: 'fresh' },
    { files: [at(4), at(2)], nextCursor: 'more' },
  )
  await feed.start()
  await feed.loadMore()
  await feed.reload()
  assert.deepEqual(cursors(), [null, 'old', null, 'fresh'])
  assert.deepEqual(feed.getState().files.map((file) => file.id), ['6', '5', '4', '2'])
  assert.equal(feed.getState().nextCursor, 'more')
  feed.destroy()
})

test('reload commits a shorter list when the fresh feed ends before the prior depth', async () => {
  const { feed, cursors } = scriptedFeed(
    { files: [file(5), file(4)], nextCursor: 'old' },
    { files: [file(3), file(2)], nextCursor: null },
    { files: [file(5), file(3)], nextCursor: 'fresh' },
    { files: [file(2)], nextCursor: null },
  )
  await feed.start()
  await feed.loadMore()
  await feed.reload()
  assert.deepEqual(cursors(), [null, 'old', null, 'fresh'])
  assert.deepEqual(feed.getState().files.map((file) => file.id), ['5', '3', '2'])
  assert.equal(feed.getState().hasMore, false)
  feed.destroy()
})

test('a failed later refresh page preserves the original list and pagination cursor', async () => {
  const { feed, cursors } = scriptedFeed(
    { files: [file(4)], nextCursor: 'old-1' },
    { files: [file(3)], nextCursor: 'old-2' },
    { files: [file(5), file(4)], nextCursor: 'fresh' },
    new Error('refresh failed'),
    { files: [file(2)], nextCursor: null },
  )
  await feed.start()
  await feed.loadMore()
  const oldFiles = feed.getState().files
  await feed.reload()
  assert.equal(feed.getState().files, oldFiles)
  assert.equal(feed.getState().nextCursor, 'old-2')
  assert.equal(feed.getState().loading, false)
  assert.equal(feed.getState().error, 'refresh failed')
  await feed.loadMore()
  assert.deepEqual(cursors(), [null, 'old-1', null, 'fresh', 'old-2'])
  assert.deepEqual(feed.getState().files.map((file) => file.id), ['4', '3', '2'])
  feed.destroy()
})

test('changing filters aborts a refresh on a later page without leaking its files or cursor', async () => {
  const gate = Promise.withResolvers()
  const { feed, requests, cursors } = scriptedFeed(
    { files: [file(4)], nextCursor: 'old' },
    { files: [file(3)], nextCursor: null },
    { files: [file(5)], nextCursor: 'fresh' },
    gate.promise,
    { files: [file('album')], nextCursor: 'album-cursor' },
  )
  await feed.start()
  await feed.loadMore()
  const reload = feed.reload()
  await tick()
  await feed.setParams({ ...base, albumId: 'album' })
  assert.equal(requests[3].signal.aborted, true)
  gate.resolve({ files: [file(4)], nextCursor: 'stale' })
  await reload
  assert.deepEqual(cursors(), [null, 'old', null, 'fresh', null])
  assert.equal(requests[4].params.get('albumId'), 'album')
  assert.deepEqual(feed.getState().files.map((file) => file.id), ['album'])
  assert.equal(feed.getState().nextCursor, 'album-cursor')
  feed.destroy()
})

test('reload rejects a cursor cycle or a non-final page with no new ids', async () => {
  for (const lastPage of [
    { files: [file(3)], nextCursor: 'fresh-1' },
    { files: [file(6), file(5)], nextCursor: 'fresh-3' },
  ]) {
    const { feed, cursors } = scriptedFeed(
      { files: [file(6), file(5)], nextCursor: 'old' },
      { files: [file(4), file(3)], nextCursor: null },
      { files: [file(6), file(5)], nextCursor: 'fresh-1' },
      { files: [file(4)], nextCursor: 'fresh-2' },
      lastPage,
    )
    await feed.start()
    await feed.loadMore()
    const oldFiles = feed.getState().files
    await feed.reload()
    assert.deepEqual(cursors(), [null, 'old', null, 'fresh-1', 'fresh-2'])
    assert.equal(feed.getState().files, oldFiles)
    assert.equal(feed.getState().loading, false)
    assert.ok(feed.getState().error)
    feed.destroy()
  }
})

test('reload bounds lookahead even when every page has new ids and a fresh cursor', async () => {
  let calls = 0
  const feed = createGalleryFeedController({
    initialParams: base,
    fetchPage: async () => {
      calls++
      if (calls === 1) return { files: [file('old', { galleryAt: '2026-01-01T12:00:00Z' })], nextCursor: 'old' }
      if (calls > 3) return { files: [], nextCursor: null }
      const files = Array.from({ length: GALLERY_FEED_PAGE_SIZE }, (_, i) =>
        file(`${calls}-${i}`, { galleryAt: '2026-01-02T12:00:00Z' }))
      return { files, nextCursor: `fresh-${calls}` }
    },
  })
  await feed.start()
  const oldFiles = feed.getState().files
  await feed.reload()
  assert.equal(calls, 3)
  assert.equal(feed.getState().files, oldFiles)
  assert.equal(feed.getState().nextCursor, 'old')
  assert.ok(feed.getState().error)
  feed.destroy()
})

test('destroy aborts in-flight work and ignores late resolutions', async () => {
  const gate = Promise.withResolvers()
  let signal
  const fetchPage = (_path, incomingSignal) => { signal = incomingSignal; return gate.promise }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler: manualScheduler(), getTzOffset: () => 0 })
  const pending = c.start()
  c.destroy()
  assert.equal(signal.aborted, true)
  gate.resolve({ files: [file(1)], nextCursor: null })
  await pending
  assert.deepEqual(c.getState().files, [])
  await c.reload()
  assert.deepEqual(c.getState().files, [])
})

test('an echoed cursor ends pagination instead of looping', async () => {
  let calls = 0
  const fetchPage = async () => {
    calls++
    return { files: [file(calls)], nextCursor: 'same' }
  }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler: manualScheduler(), getTzOffset: () => 0 })
  await c.start()
  await c.loadMore()
  assert.equal(c.getState().hasMore, false)
  await c.loadMore()
  assert.equal(calls, 2)
  c.destroy()
})

test('upload-completed subscription reloads and unsubscribes cleanly', () => {
  const listeners = new Map()
  const target = {
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type) { listeners.delete(type) },
  }
  let count = 0
  const off = subscribeToUploadCompleted(() => { count++ }, target)
  listeners.get('9drive:upload-completed')()
  assert.equal(count, 1)
  off()
  assert.equal(listeners.has('9drive:upload-completed'), false)
})

test('tzOffset comes from getTimezoneOffset by default and reload clears a pending debounce', async () => {
  const scheduler = manualScheduler()
  const seen = []
  const fetchPage = async (path) => { seen.push(path); return { files: [file(1)], nextCursor: null } }
  const c = createGalleryFeedController({ fetchPage, initialParams: base, scheduler })
  await c.start()
  assert.equal(new URL(seen[0], 'https://example.test').searchParams.get('tzOffset'), String(new Date().getTimezoneOffset()))
  seen.length = 0
  void c.setParams({ ...base, q: 'later' })
  assert.equal(scheduler.pending, 1)
  await c.reload()
  assert.equal(scheduler.pending, 0)
  assert.equal(seen.length, 1)
  assert.equal(new URL(seen[0], 'https://example.test').searchParams.get('q'), 'later')
  scheduler.flush()
  await tick()
  assert.equal(seen.length, 1)
  c.destroy()
})


test('a failed album change never displays the previous album or follows its cursor', async () => {
  const feed = createGalleryFeedController({
    initialParams: base,
    fetchPage: async path => path.includes('albumId=') ? {} : { files: [file(1)], nextCursor: 'old' },
  })
  await feed.start()
  await feed.setParams({ ...base, albumId: 'new' })
  assert.ok(feed.getState().error)
  assert.equal(feed.getState().loading, false)
  assert.deepEqual(feed.getState().files, [])
  assert.equal(feed.getState().hasMore, false)
  feed.destroy()
})

// --- Large-library pagination -------------------------------------------------
// A simulated keyset server over an in-memory list. Cursors are offsets;
// the controller logic under test (bounds, splice, id index) is cursor-
// agnostic, and the real server's (galleryAt, id) cursor is exercised by
// the scripted-feed tests above. Bounded refresh kicks in above 240 loaded
// items (scanLimit = depth + max(depth, 60) exceeds 480), so depths of
// 300-1020 here cover the deep-library paths deterministically.

function simulatedGalleryFeed(count, { pageSize = 60, ascending = false, beforeRespond } = {}) {
  const at = (i) => new Date(Date.UTC(2026, 0, 1) + (ascending ? i : -i) * 60_000).toISOString()
  const make = (id, i, extra = {}) => file(id, { galleryAt: at(i), ...extra })
  let server = Array.from({ length: count }, (_, i) => make(`f${i}`, i))
  let calls = 0
  const feed = createGalleryFeedController({
    initialParams: { ...base, order: ascending ? 'asc' : 'desc' },
    scheduler: manualScheduler(),
    getTzOffset: () => 0,
    fetchPage: async (path) => {
      calls++
      if (beforeRespond) await beforeRespond(calls, path)
      const cursor = new URL(path, 'https://example.test').searchParams.get('cursor')
      const start = cursor ? Number(cursor) : 0
      return {
        files: server.slice(start, start + pageSize).map((f) => ({ ...f })),
        nextCursor: start + pageSize < server.length ? String(start + pageSize) : null,
      }
    },
  })
  return {
    feed, make, calls: () => calls,
    resetCalls: () => { calls = 0 },
    setServer: (next) => { server = next },
    getServer: () => server,
  }
}

async function loadDepth(feed, depth) {
  await feed.start()
  while (feed.getState().files.length < depth && feed.getState().hasMore) await feed.loadMore()
}

const idsOf = (feed) => feed.getState().files.map((f) => f.id)

test('refresh constants bound a single upload to a handful of requests', () => {
  assert.equal(GALLERY_REFRESH_MAX_ITEMS, GALLERY_FEED_PAGE_SIZE * 8)
  assert.ok(GALLERY_REFRESH_MAX_PAGES <= 16)
})

test('deep refresh splices the fresh head onto the preserved list instead of rescanning the depth', async () => {
  const sim = simulatedGalleryFeed(2000)
  const { feed } = sim
  await loadDepth(feed, 1020)
  assert.equal(feed.getState().nextCursor, '1020')
  sim.setServer([sim.make('u0', -1), sim.make('u1', -2), sim.make('u2', -3), ...sim.getServer()])
  sim.resetCalls()

  await feed.reload()

  // 8 pages / 480 items fetched, not the ~34 pages a full-depth rescan needs.
  assert.equal(sim.calls(), 8)
  assert.ok(sim.calls() <= GALLERY_REFRESH_MAX_PAGES)
  assert.equal(feed.getState().error, null)
  assert.deepEqual(idsOf(feed).slice(0, 4), ['u0', 'u1', 'u2', 'f0'])
  assert.equal(feed.getState().files.length, 1023)
  assert.equal(feed.getState().files.at(-1).id, 'f1019')
  // Old cursor kept: scroll depth and selection survive the splice.
  assert.equal(feed.getState().nextCursor, '1020')
  assert.equal(new Set(idsOf(feed)).size, idsOf(feed).length)

  await feed.loadMore()
  assert.equal(feed.getState().files.length, 1080)
  assert.equal(feed.getState().files.at(-1).id, 'f1076')
  assert.equal(new Set(idsOf(feed)).size, idsOf(feed).length)
  feed.destroy()
})

test('moderate-depth refresh still fully replaces and follows the fresh cursor', async () => {
  const sim = simulatedGalleryFeed(1000)
  const { feed } = sim
  await loadDepth(feed, 300)
  sim.setServer([sim.make('u0', -1), sim.make('u1', -2), sim.make('u2', -3), ...sim.getServer()])
  sim.resetCalls()

  await feed.reload()

  // Tail reached at 360 items, before the 480 cap: wholesale commit.
  assert.equal(sim.calls(), 6)
  assert.equal(feed.getState().files.length, 360)
  assert.deepEqual(idsOf(feed).slice(0, 4), ['u0', 'u1', 'u2', 'f0'])
  assert.equal(feed.getState().files.at(-1).id, 'f356')
  assert.equal(feed.getState().nextCursor, '360')
  feed.destroy()
})

test('bounded refresh that never rejoins the loaded list fails and preserves it', async () => {
  const sim = simulatedGalleryFeed(1000)
  const { feed } = sim
  await loadDepth(feed, 300)
  const oldFiles = feed.getState().files
  // Entire library replaced by newer items: no shared id to splice at.
  sim.setServer(Array.from({ length: 1000 }, (_, i) => sim.make(`g${i}`, i - 10000)))
  sim.resetCalls()

  await feed.reload()

  assert.equal(sim.calls(), 8)
  assert.equal(feed.getState().files, oldFiles)
  assert.equal(feed.getState().nextCursor, '300')
  assert.equal(feed.getState().loading, false)
  assert.ok(feed.getState().error)
  feed.destroy()
})

test('bounded refresh drops window deletions from the id index and re-admits an item that returns beyond the cursor', async () => {
  const sim = simulatedGalleryFeed(1000)
  const { feed } = sim
  await loadDepth(feed, 300)
  const old = sim.getServer()
  const deleted = old[1]
  // 200 insertions push the old tail past the 480-item cap, so the splice
  // path (not the wholesale path) commits this refresh.
  const inserts = Array.from({ length: 200 }, (_, i) => sim.make(`u${i}`, i - 200))
  sim.setServer([...inserts, old[0], ...old.slice(2)])
  sim.resetCalls()

  await feed.reload()

  assert.equal(sim.calls(), 8)
  assert.deepEqual(idsOf(feed).slice(0, 2), ['u0', 'u1'])
  assert.equal(idsOf(feed)[200], 'f0')
  assert.equal(idsOf(feed)[201], 'f2')
  assert.equal(idsOf(feed).includes('f1'), false)
  assert.equal(feed.getState().files.length, 499)
  assert.equal(feed.getState().nextCursor, '300')

  // The item moves back beyond the preserved cursor; the next page must
  // append it rather than dedupe against a stale index entry.
  const current = sim.getServer()
  sim.setServer([...current.slice(0, 300), deleted, ...current.slice(300)])
  await feed.loadMore()
  assert.equal(feed.getState().files.at(-1).id, 'f1')
  assert.equal(idsOf(feed).filter((id) => id === 'f1').length, 1)
  feed.destroy()
})

test('bounded refresh ends cleanly when the fresh feed ends before the cap', async () => {
  const sim = simulatedGalleryFeed(1000)
  const { feed } = sim
  await loadDepth(feed, 300)
  sim.setServer(sim.getServer().slice(0, 100))
  sim.resetCalls()

  await feed.reload()

  assert.equal(sim.calls(), 2)
  assert.equal(feed.getState().files.length, 100)
  assert.equal(feed.getState().hasMore, false)
  assert.equal(feed.getState().error, null)
  feed.destroy()
})

test('bounded refresh splices at the head in ascending order too', async () => {
  const sim = simulatedGalleryFeed(1000, { ascending: true })
  const { feed } = sim
  await loadDepth(feed, 300)
  const inserts = Array.from({ length: 200 }, (_, i) => sim.make(`n${i}`, i - 200))
  sim.setServer([sim.make('a0', -202), sim.make('a1', -201), ...inserts, ...sim.getServer()])
  sim.resetCalls()

  await feed.reload()

  assert.equal(sim.calls(), 8)
  assert.deepEqual(idsOf(feed).slice(0, 3), ['a0', 'a1', 'n0'])
  assert.equal(feed.getState().files.length, 502)
  assert.equal(feed.getState().files.at(-1).id, 'f299')
  assert.equal(feed.getState().nextCursor, '300')
  feed.destroy()
})

test('changing filters during a bounded refresh aborts it without splicing stale pages', async () => {
  const gate = Promise.withResolvers()
  let armed = false
  const sim = simulatedGalleryFeed(1000, {
    beforeRespond: async (call) => { if (armed && call === 2) await gate.promise },
  })
  const { feed } = sim
  await loadDepth(feed, 300)
  sim.setServer([sim.make('u0', -1), ...sim.getServer()])
  sim.resetCalls()
  armed = true

  const reloading = feed.reload()
  while (sim.calls() < 2) await tick()
  await feed.setParams({ ...base, kind: 'video' })
  gate.resolve()
  await reloading

  // Refresh made no further requests after the abort; only the new
  // filter's first page (call 3) is visible.
  assert.equal(sim.calls(), 3)
  assert.equal(feed.getState().files.length, GALLERY_FEED_PAGE_SIZE)
  assert.equal(feed.getState().files[0].id, 'u0')
  assert.equal(feed.getState().nextCursor, '60')
  assert.equal(feed.getState().error, null)
  feed.destroy()
})

test('mergeGalleryPage fast path appends against a supplied id index without rescanning existing', () => {
  const existing = Array.from({ length: 1000 }, (_, i) => file(i))
  const existingIds = new Set(existing.map((f) => f.id))
  const result = mergeGalleryPage(existing, { incoming: [file(999), file(1000), file(1000, { name: 'dup.jpg' })], mode: 'more', existingIds })
  assert.equal(result.length, 1001)
  assert.equal(result[0], existing[0])
  assert.equal(result.at(-1).id, '1000')
  assert.equal(existing.length, 1000)
})

test('reducer commit installs pre-merged files and clears loading flags', () => {
  let state = galleryFeedReducer(initialGalleryFeedState(), { type: 'success', mode: 'first', files: [file(1)], nextCursor: 'c1' })
  state = galleryFeedReducer(state, { type: 'start', mode: 'more' })
  state = galleryFeedReducer(state, { type: 'commit', files: [file(1), file(2)], nextCursor: 'c2' })
  assert.deepEqual(state.files.map((f) => f.id), ['1', '2'])
  assert.equal(state.nextCursor, 'c2')
  assert.equal(state.loadingMore, false)
  assert.equal(state.error, null)
})

test('acknowledged edits beyond a bounded refresh stay visible at their original depth', async () => {
  const { feed, resetCalls, calls } = simulatedGalleryFeed(2000)
  await loadDepth(feed, 1020)
  resetCalls()
  await feed.reconcile({ fileIds: ['f905'], starred: true })
  assert.equal(feed.getState().files[905].starred, true)
  await feed.reconcile({ fileIds: ['f905'], removedFromAlbum: 'different' })
  assert.equal(feed.getState().files[905].id, 'f905')
  await feed.reconcile({ fileIds: ['f905'], trashed: true })
  assert.equal(feed.getState().files[905].id, 'f906')
  assert.equal(calls(), 16)
  feed.destroy()
})
