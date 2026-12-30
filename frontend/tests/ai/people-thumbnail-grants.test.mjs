import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const entry = 'people-grant-test-entry'
const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn', mode: 'ai',
  resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
  plugins: [{ name: entry, enforce: 'pre',
    resolveId(source, importer) {
      if (source === entry) return `\0${entry}`
      if ((importer?.includes('/people-thumbnail-') || importer?.endsWith('/thumbnail-listing-grants.ts')) && source === './thumbnail-database') return '\0people-binding'
      if (importer?.includes('/people-thumbnail-') && source === './thumbnail-policy') return '\0people-fresh'
      if (importer?.endsWith('/people-thumbnail-batch-request.ts') && source === './api') return '\0people-api'
      if (importer?.includes('/people-thumbnail-') && source === './people-thumbnail-read') return '\0people-read'
      return null
    },
    load(id) {
      if (id === `\0${entry}`) return `export { authorizedPeopleThumbnails } from '@/lib/people-thumbnail-authorize';
        export * from '@/lib/people-thumbnail-listing'; export * from '@/lib/people-thumbnail-contract';
        export { createThumbnailCache } from '@/lib/thumbnail-cache'; export { createPeopleApi } from '@/modules/ai/people/api';
        export { takeThumbnailListingGrant, invalidateThumbnailListingGrants } from '@/lib/thumbnail-listing-grants'`
      if (id === '\0people-binding') return `export const thumbnailBinding = () => globalThis.__peopleBinding`
      if (id === '\0people-fresh') return `export const canReuseSession = () => globalThis.__peopleFresh !== false`
      if (id === '\0people-api') return `export const apiFetch = (...args) => globalThis.__peopleApi(...args)`
      if (id === '\0people-read') return `export const assertPeopleSession = binding => { if (binding !== globalThis.__peopleBinding) throw new DOMException('changed','AbortError') };
        export const scheduleReadyFace = (...args) => globalThis.__faceJob(...args);
        export const scheduleResolvedFace = () => { throw new Error('unexpected resolve') }`
      return null
    },
  }],
  build: { write: false, lib: { entry, formats: ['es'] }, rollupOptions: { input: entry, output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const mod = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
const id = 'a'.repeat(64)
const second = 'b'.repeat(64)
const revision = 'c'.repeat(64)
const grant = (id, ignored = false, frame) => ({ id, ignored, ...(frame === undefined ? {} : { frame }), state: 'ready', revision, bytes: 1, digest: 'd'.repeat(64), local: true })
const path = (id, query = '') => `/system/ai/people/faces/${id}/thumbnail${query}`
const memory = () => {
  const events = []
  const inner = () => ({ ready: Promise.resolve('blob:face'), invalidated: new Promise(() => {}), url: 'blob:face', release() {}, promote() {} })
  return { events, hasReady() { return false }, acquireFrom(key) { events.push(key); return inner() }, invalidate(id) { events.push(`invalidate:${id}`) }, invalidateFaceVariant() {}, clear() { events.push('clear') } }
}
const cleanup = cache => { cache.clear(); delete globalThis.__peopleBinding; delete globalThis.__peopleApi; delete globalThis.__peopleFresh }

test('fresh listing grants are single-use, variant-specific and gate each RAM reuse', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  const cache = mod.authorizedPeopleThumbnails(store)
  const calls = []
  globalThis.__peopleApi = async (_path, options) => {
    const { items } = JSON.parse(options.body)
    calls.push(items)
    return { items: items.map(item => grant(item.id, item.ignored, item.frame)) }
  }
  try {
    const ticket = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(ticket, { values: [grant(id, true, 3)], allowed: [{ id, ignored: true, frame: 3 }] })
    const first = cache.acquire(path(id, '?frame=3&ignored=1'), 'visible')
    assert.equal(await first.ready, 'blob:face')
    assert.equal(calls.length, 0)
    first.release()
    const secondLease = cache.acquire(path(id, '?frame=3&ignored=1'), 'visible')
    assert.equal(await secondLease.ready, 'blob:face')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], [{ id, ignored: true, frame: 3 }])
    assert.match(store.events[0], /frame=3&ignored=1&revision=/)
    secondLease.release()
  } finally { cleanup(cache) }
})

test('batch authorization groups variants, denies without fallback, and rejects malformed data', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  const cache = mod.authorizedPeopleThumbnails(store)
  const calls = []
  try {
    globalThis.__peopleApi = async (_path, options) => {
      const items = JSON.parse(options.body).items
      calls.push(items)
      return { items: items.map(item => item.id === id ? { ...item, state: 'denied' } : grant(item.id, item.ignored, item.frame)) }
    }
    const denied = cache.acquire(path(id), 'visible')
    const allowed = cache.acquire(path(second, '?ignored=1'), 'visible')
    await assert.rejects(denied.ready, /unavailable/)
    assert.equal(await allowed.ready, 'blob:face')
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], [{ id, ignored: false }, { id: second, ignored: true }])
    allowed.release()
    globalThis.__peopleApi = async () => ({ items: [{ id, ignored: false, state: 'ready', revision, bytes: 1, digest: 'bad', local: true }] })
    await assert.rejects(cache.acquire(path(id), 'visible').ready, /Invalid People thumbnail grant/)
  } finally { cleanup(cache) }
})

test('listing races, invalidation, session changes and exact frame identity do not authorize stale responses', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  const cache = mod.authorizedPeopleThumbnails(store)
  try {
    const old = mod.beginPeopleThumbnailListing()
    const newer = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(newer, { values: [grant(id, false, 4)], allowed: [{ id, ignored: false, frame: 4 }] })
    mod.acceptPeopleThumbnailListing(old, { values: [grant(id, false, 3)], allowed: [{ id, ignored: false, frame: 3 }] })
    assert.equal(mod.takePeopleThumbnailGrant({ id, ignored: false, frame: 3 }), undefined)
    assert.equal(mod.takePeopleThumbnailGrant({ id, ignored: false, frame: 4 }).frame, 4)
    const stale = mod.beginPeopleThumbnailListing()
    cache.invalidate(id)
    mod.acceptPeopleThumbnailListing(stale, { values: [grant(id)], allowed: [{ id, ignored: false }] })
    assert.equal(mod.takePeopleThumbnailGrant({ id, ignored: false }), undefined)
    let resolve
    globalThis.__peopleApi = () => new Promise(done => { resolve = done })
    const lease = cache.acquire(path(id), 'visible')
    await new Promise(done => setTimeout(done, 10))
    globalThis.__peopleBinding = 'other-session'
    resolve({ items: [grant(id)] })
    await assert.rejects(lease.ready, { name: 'AbortError' })
  } finally { cleanup(cache) }
})


test('real People RAM cache is reused only after a fresh grant and invalidated by face id', async () => {
  globalThis.__peopleBinding = 'session'
  let auth = 0
  let bytes = 0
  let receiptDigest = 'd'.repeat(64)
  const blobBytes = new Uint8Array(30)
  const view = new DataView(blobBytes.buffer)
  blobBytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, blobBytes.length - 8, true)
  blobBytes.set(Buffer.from('WEBPVP8X'), 8)
  view.setUint32(16, 10, true)
  blobBytes[24] = blobBytes[27] = 7
  const blob = new Blob([blobBytes], { type: 'image/webp' })
  globalThis.__faceJob = () => { bytes++; return { ready: Promise.resolve(blob), cancel() {}, promote() {} } }
  globalThis.__peopleApi = async (_path, options) => {
    auth++
    const { items } = JSON.parse(options.body)
    return { items: items.map(item => ({ ...grant(item.id, item.ignored, item.frame), digest: receiptDigest })) }
  }
  const store = mod.createThumbnailCache({
    schedule: () => { throw new Error('unexpected direct request') }, endpoint: 'face', reuse: true,
    canReuse: () => true, sessionId: () => globalThis.__peopleBinding, profileEdge: 192,
    createImage: () => ({ naturalWidth: 8, naturalHeight: 8, decode: async () => {}, removeAttribute() {} }),
    createUrl: () => 'blob:face', revokeUrl: () => {},
  })
  const cache = mod.authorizedPeopleThumbnails(store)
  try {
    const first = cache.acquire(path(id), 'visible')
    assert.equal(await first.ready, 'blob:face')
    first.release()
    assert.equal(bytes, 1)
    const warm = cache.acquire(path(id), 'visible')
    assert.equal(await warm.ready, 'blob:face')
    assert.equal(auth, 2)
    assert.equal(bytes, 1)
    warm.release()
    receiptDigest = 'e'.repeat(64)
    const changedReceipt = cache.acquire(path(id), 'visible')
    assert.equal(await changedReceipt.ready, 'blob:face')
    assert.equal(bytes, 2, 'a changed receipt cannot reuse a stale RAM entry')
    changedReceipt.release()
    cache.invalidate(id)
    const again = cache.acquire(path(id), 'visible')
    assert.equal(await again.ready, 'blob:face')
    assert.equal(auth, 4)
    assert.equal(bytes, 3)
    again.release()
  } finally { cleanup(cache); delete globalThis.__faceJob }
})


test('People API captures fresh page grants for album, face and suggestion covers', async () => {
  globalThis.__peopleBinding = 'session'
  const cover = 'e'.repeat(64)
  const suggestion = 'f'.repeat(64)
  const person = (faceId, name) => ({ id: name, kind: 'cluster', identityId: null, profileIds: ['model'], clusterIds: [name],
    name, hidden: false, coverId: faceId, photoCount: 1, manualCover: false, provisional: false })
  const face = { id, fileId: 'file', profileId: 'model', personId: null, confirmed: false, suggestion: person(suggestion, 'suggestion'), alternative: null,
    skipped: false, date: '2026-01-01', slot: 0, ignored: true }
  const result = { items: [face], total: 1, revision: 1, person: person(cover, 'album'),
    thumbnailGrants: [grant(id, true), grant(cover), grant(suggestion)] }
  const api = mod.createPeopleApi({ fetchJson: async () => result })
  try {
    await api.listFaces({ view: 'ignored', personId: null, offset: 0 })
    assert.equal(mod.takePeopleThumbnailGrant({ id, ignored: true }).id, id)
    assert.equal(mod.takePeopleThumbnailGrant({ id: cover, ignored: false }).id, cover)
    assert.equal(mod.takePeopleThumbnailGrant({ id: suggestion, ignored: false }).id, suggestion)
    const controller = new AbortController()
    controller.abort()
    await api.listFaces({ view: 'ignored', personId: null, offset: 0, signal: controller.signal })
    assert.equal(mod.takePeopleThumbnailGrant({ id, ignored: true }), undefined)
  } finally { delete globalThis.__peopleBinding; mod.invalidatePeopleListingGrants() }
})


test('leases cancel independently and face invalidation fences an in-flight authorization', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  const cache = mod.authorizedPeopleThumbnails(store)
  let resolve
  let requestSignal
  globalThis.__peopleApi = (_path, options) => { requestSignal = options.signal; return new Promise(done => { resolve = done }) }
  try {
    const first = cache.acquire(path(id), 'visible')
    const secondLease = cache.acquire(path(id), 'visible')
    await new Promise(done => setTimeout(done, 10))
    first.release()
    await assert.rejects(first.ready, { name: 'AbortError' })
    assert.equal(requestSignal.aborted, false)
    resolve({ items: [grant(id)] })
    assert.equal(await secondLease.ready, 'blob:face')
    secondLease.release()
    const frame = cache.acquire(path(id, '?frame=3'), 'visible')
    await new Promise(done => setTimeout(done, 10))
    cache.invalidate(id)
    await assert.rejects(frame.ready, { name: 'AbortError' })
    assert.equal(requestSignal.aborted, true)
    resolve({ items: [grant(id, false, 3)] })
    await new Promise(done => setTimeout(done, 5))
    assert.equal(store.events.filter(value => value.includes('frame=3')).length, 0)
  } finally { cleanup(cache) }
})

test('authorization failures do not fall back to individual face requests', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  const cache = mod.authorizedPeopleThumbnails(store)
  globalThis.__peopleApi = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }) }
  try {
    await assert.rejects(cache.acquire(path(id), 'visible').ready, /forbidden/)
    assert.deepEqual(store.events, [])
  } finally { cleanup(cache) }
})


test('authorization batches are capped at forty faces', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  const cache = mod.authorizedPeopleThumbnails(store)
  const sizes = []
  globalThis.__peopleApi = async (_path, options) => {
    const { items } = JSON.parse(options.body)
    sizes.push(items.length)
    return { items: items.map(item => grant(item.id, item.ignored, item.frame)) }
  }
  try {
    const leases = Array.from({ length: 45 }, (_, index) => cache.acquire(path(index.toString(16).padStart(64, '0')), 'visible'))
    await Promise.all(leases.map(lease => lease.ready))
    assert.deepEqual(sizes, [40, 5])
    leases.forEach(lease => lease.release())
  } finally { cleanup(cache) }
})


test('only exact listing identities and exclusive, well-formed ready locators are accepted', () => {
  globalThis.__peopleBinding = 'session'
  const local = grant(id, false, 3)
  const { local: _local, ...receipt } = local
  const url = 'https://storage.example/face?X-Amz-Signature=abc&versionId=1'
  const direct = { ...receipt, url }
  const cached = { ...receipt, cached: true }
  try {
    const conditional = { ...receipt, url: 'https://storage.example/face?X-Amz-Signature=abc&X-Amz-SignedHeaders=host%3Bif-match', ifMatch: '"tag"' }
    for (const valid of [local, direct, cached, conditional]) assert.equal(mod.isFaceGrant(valid), true)
    const invalid = [
      receipt, { ...receipt, local: false }, { ...receipt, cached: false },
      { ...local, cached: true }, { ...local, url }, { ...cached, url },
      { ...cached, ifMatch: '"tag"' }, { ...direct, local: false },
      { ...direct, url: 'https://storage.example/unsigned' }, { ...direct, url: 'http://storage.example/face' },
      { ...direct, ifMatch: 'bad' }, { ...direct, ifMatch: '"tag"' },
      { id, ignored: false, state: 'resolve', local: true },
    ]
    for (const item of invalid) assert.equal(mod.isFaceGrant(item), false)
    const ticket = mod.beginPeopleThumbnailListing()
    assert.throws(() => mod.acceptPeopleThumbnailListing(ticket, { values: [local], allowed: [{ id, ignored: false }] }), /Invalid People thumbnail grant/)
    assert.throws(() => mod.acceptPeopleThumbnailListing(ticket, { values: [direct], allowed: [{ id, ignored: false, frame: 3 }] }), /Invalid People thumbnail grant/)
    assert.throws(() => mod.acceptPeopleThumbnailListing(ticket, { values: [cached], allowed: [{ id, ignored: false, frame: 3 }] }), /Invalid People thumbnail grant/)
  } finally { delete globalThis.__peopleBinding; mod.invalidatePeopleListingGrants() }
})


test('authorization retries recompute known only from a still-resident face', async () => {
  globalThis.__peopleBinding = 'session'
  const store = memory()
  let resident = true
  store.hasReady = () => resident
  const cache = mod.authorizedPeopleThumbnails(store)
  const requests = []
  globalThis.__peopleApi = async (_path, options) => {
    const { items } = JSON.parse(options.body)
    requests.push(items)
    if (requests.length === 1) { resident = false; throw Object.assign(new Error('busy'), { status: 503 }) }
    return { items: [grant(id)] }
  }
  try {
    const ticket = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(ticket, { values: [grant(id)], allowed: [{ id, ignored: false }] })
    const first = cache.acquire(path(id), 'visible')
    await first.ready
    first.release()
    const retry = cache.acquire(path(id), 'visible')
    await retry.ready
    retry.release()
    assert.equal(requests.length, 2)
    assert.equal(requests[0][0].known, revision)
    assert.equal(requests[1][0].known, undefined)
  } finally { cleanup(cache) }
})

test('People album accepts only validated Gallery file grants, fenced by session and abort', async () => {
  globalThis.__peopleBinding = 'album-session'
  const fileId = 'photo-1'
  const version = '1'.repeat(64)
  const file = { id: fileId, name: 'photo.jpg', mimeType: 'image/jpeg', thumbnailVersion: version, createdAt: '2026-01-01' }
  const face = { id, fileId, profileId: 'model', personId: null, confirmed: false, suggestion: null, alternative: null,
    skipped: false, date: '2026-01-01', slot: 0 }
  const fileGrant = { id: fileId, state: 'ready', version, revision: '2'.repeat(64), digest: '3'.repeat(64), bytes: 24, local: true }
  const intruderGrant = { ...fileGrant, id: 'other-file' }
  const page = { items: [face], files: [file], person: null, revision: 1, total: 1,
    fileThumbnailGrants: [fileGrant, intruderGrant], thumbnailGrants: [grant(id)] }
  const options = { view: 'person', personId: 'person', offset: 0 }
  try {
    const api = mod.createPeopleApi({ fetchJson: async () => page })
    await api.listFaces(options)
    assert.deepEqual(mod.takeThumbnailListingGrant(fileId, version), fileGrant)
    assert.equal(mod.takeThumbnailListingGrant('other-file', version), undefined)
    await api.listFaces({ view: 'review', personId: null, offset: 0 })
    assert.equal(mod.takeThumbnailListingGrant(fileId, version), undefined)
    assert.equal(mod.takePeopleThumbnailGrant({ id, ignored: false }).id, id)

    const controller = new AbortController()
    let finishAborted
    const aborted = mod.createPeopleApi({ fetchJson: () => new Promise(resolve => { finishAborted = resolve }) }).listFaces({ ...options, signal: controller.signal })
    controller.abort()
    finishAborted(page)
    await aborted
    assert.equal(mod.takeThumbnailListingGrant(fileId, version), undefined)

    await assert.rejects(mod.createPeopleApi({ fetchJson: async () => ({ ...page, files: [{ ...file, id: 'other-file' }] }) }).listFaces(options), /Invalid face list/)
    assert.equal(mod.takeThumbnailListingGrant('other-file', version), undefined)
    let finish
    const pending = mod.createPeopleApi({ fetchJson: () => new Promise(resolve => { finish = resolve }) }).listFaces(options)
    globalThis.__peopleBinding = 'another-session'
    finish(page)
    await pending
    assert.equal(mod.takeThumbnailListingGrant(fileId, version), undefined)
  } finally {
    delete globalThis.__peopleBinding
    mod.invalidatePeopleListingGrants()
    mod.invalidateThumbnailListingGrants()
  }
})

test('newer album listings fence older Gallery grants', async () => {
  globalThis.__peopleBinding = 'album-race'
  const version = '4'.repeat(64)
  const file = { id: 'photo-race', name: 'photo.jpg', mimeType: 'image/jpeg', thumbnailVersion: version, createdAt: '2026-01-01' }
  const face = { id, fileId: file.id, profileId: 'model', personId: null, confirmed: false, suggestion: null, alternative: null,
    skipped: false, date: '2026-01-01', slot: 0 }
  const base = { items: [face], files: [file], person: null, revision: 1, total: 1 }
  const olderGrant = { id: file.id, state: 'ready', version, revision: '5'.repeat(64), digest: '6'.repeat(64), bytes: 24, local: true }
  const newerGrant = { ...olderGrant, revision: '7'.repeat(64) }
  let finishOld
  try {
    const oldApi = mod.createPeopleApi({ fetchJson: () => new Promise(resolve => { finishOld = resolve }) })
    const newApi = mod.createPeopleApi({ fetchJson: async () => ({ ...base, fileThumbnailGrants: [newerGrant] }) })
    const options = { view: 'person', personId: 'person', offset: 0 }
    const pending = oldApi.listFaces(options)
    await newApi.listFaces(options)
    finishOld({ ...base, fileThumbnailGrants: [olderGrant] })
    await pending
    assert.deepEqual(mod.takeThumbnailListingGrant(file.id, version), newerGrant)
  } finally {
    delete globalThis.__peopleBinding
    mod.invalidatePeopleListingGrants()
    mod.invalidateThumbnailListingGrants()
  }
})
