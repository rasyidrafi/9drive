import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const stubs = {
    'api.ts': `export const apiFetch = (...args) => globalThis.__coverFetch(...args);`,
    'thumbnail-database.ts': `export const thumbnailBinding = () => 'session';
      export const thumbnailIndex = (...args) => globalThis.__coverIndex(...args);
      export const discardObservedThumbnail = async (...args) => globalThis.__coverDiscard?.(...args);`,
    'thumbnail-grant.ts': `export const assertThumbnailSession = () => {};
      export const coverKey = ({id, revision}) => id + ':' + revision;
      export const prepareCover = async (...args) => { globalThis.__coverPrepare?.(...args); return () => {} };`,
    'thumbnail-listing-grants.ts': `export const takeThumbnailListingGrant = id => { const item = globalThis.__coverListing.get(id); globalThis.__coverListing.delete(id); return item };
      export const thumbnailListingSequence = () => 0; export const invalidateThumbnailListingGrants = () => {};`,
    'thumbnail-policy.ts': `export const thumbnailReuse = true; export const canReuseSession = () => globalThis.__coverFresh !== false;`,
    'thumbnail-scheduler-policy.ts': `export const deviceBudget = () => ({prefetch:true});
      export const isTransientError = () => false; export const observeNetworkChanges = () => {};`,
  }
async function loadCache() {
  const bundle = await build({
    configFile: false, envFile: false, logLevel: 'warn',
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    plugins: [{
      name: 'thumbnail-test-stubs',
      enforce: 'pre',
      resolveId(source, importer) {
        if (!importer?.endsWith('/thumbnail-batch.ts')) return null
        const name = `${source.split('/').at(-1)}.ts`
        return name in stubs ? `\0stub:${name}` : null
      },
      load(id) { return id.startsWith('\0stub:') ? stubs[id.slice(6)] : null },
    }],
    build: { write: false, lib: { entry: fileURLToPath(new URL('../src/lib/thumbnail-batch.ts', import.meta.url)), formats: ['es'] },
      rollupOptions: { output: { codeSplitting: false } } },
  })
  const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
  return (await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)).authorizedThumbnails
}

const version = 'c'.repeat(64)
const grant = id => ({ id, version, state: 'ready', revision: 'a'.repeat(64), digest: 'b'.repeat(64), bytes: 1, cached: true })
const inner = () => ({ ready: Promise.resolve('blob:resident'), invalidated: new Promise(() => {}), url: 'blob:resident', release() {}, promote() {} })
const path = id => `/files/${id}/thumbnail?v=${version}`

test('resident authorization does not wait for a cold tile’s IndexedDB lookup', async () => {
  const authorizedThumbnails = await loadCache()
  globalThis.__coverListing = new Map()
  globalThis.__coverFetch = async (_path, options) => ({ items: JSON.parse(options.body).items.map(({id}) => grant(id)) })
  let unblock
  let reads = 0
  globalThis.__coverIndex = () => ++reads === 1 ? Promise.resolve(undefined) : new Promise(resolve => { unblock = resolve })
  const cache = authorizedThumbnails({ hasReady: () => true, acquireFrom: inner, acquire: inner, invalidate() {}, clear() {} })
  const warmPath = `/files/warm/thumbnail?v=${version}`
  const first = cache.acquire(warmPath, 'visible')
  assert.equal(await first.ready, 'blob:resident')
  first.release()
  const cold = cache.acquire(`/files/cold/thumbnail?v=${version}`, 'visible')
  const warm = cache.acquire(warmPath, 'visible')
  try {
    assert.equal(await Promise.race([warm.ready, new Promise(resolve => setTimeout(() => resolve('timeout'), 100))]), 'blob:resident')
  } finally {
    cold.release()
    warm.release()
    unblock?.(undefined)
    delete globalThis.__coverIndex
    delete globalThis.__coverFetch
    delete globalThis.__coverListing
  }
})


test('listing RAM hits deliver independently of cold storage and a slow unlisted authorization', async () => {
  const authorizedThumbnails = await loadCache()
  globalThis.__coverListing = new Map([['listed', grant('listed')]])
  let unblockIndex, unblockRequest, requestStarted
  const requestSeen = new Promise(resolve => { requestStarted = resolve })
  let reads = 0
  globalThis.__coverIndex = () => ++reads === 1 ? new Promise(resolve => { unblockIndex = resolve }) : Promise.resolve(undefined)
  globalThis.__coverFetch = (_path, options) => {
    const items = JSON.parse(options.body).items
    requestStarted(items)
    return new Promise(resolve => { unblockRequest = () => resolve({ items: items.map(({ id }) => grant(id)) }) })
  }
  const cache = authorizedThumbnails({ hasReady: key => key.startsWith('listed:'), acquireFrom: inner, invalidate() {}, clear() {} })
  const listed = cache.acquire(path('listed'), 'visible')
  const cold = cache.acquire(path('cold'), 'visible')
  try {
    assert.equal(await Promise.race([listed.ready, new Promise(resolve => setTimeout(() => resolve('timeout'), 100))]), 'blob:resident')
    assert.equal(typeof unblockIndex, 'function')
    unblockIndex(undefined)
    assert.deepEqual((await requestSeen).map(item => item.id), ['cold'])
    assert.equal(await listed.ready, 'blob:resident')
    unblockRequest()
    assert.equal(await cold.ready, 'blob:resident')
  } finally {
    listed.release(); cold.release(); unblockIndex?.(undefined); unblockRequest?.()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing
  }
})

test('mixed listing and network reject malformed delivery grants per item', async () => {
  const authorizedThumbnails = await loadCache()
  globalThis.__coverListing = new Map([['listed', grant('listed')]])
  globalThis.__coverIndex = async () => undefined
  globalThis.__coverFetch = async (_path, options) => ({ items: JSON.parse(options.body).items.map(({id}) =>
    id === 'bad' ? { ...grant(id), local: true } : grant(id)) })
  const cache = authorizedThumbnails({ hasReady: () => true, acquireFrom: inner, invalidate() {}, clear() {} })
  const listed = cache.acquire(path('listed'), 'visible')
  const good = cache.acquire(path('good'), 'visible')
  const bad = cache.acquire(path('bad'), 'visible')
  try {
    const rejected = assert.rejects(bad.ready, /Invalid thumbnail authorization/)
    assert.equal(await listed.ready, 'blob:resident')
    assert.equal(await good.ready, 'blob:resident')
    await rejected
  } finally {
    listed.release(); good.release(); bad.release()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing
  }
})


test('network batch failure does not fail an independently listed tile', async () => {
  const authorizedThumbnails = await loadCache()
  globalThis.__coverListing = new Map([['listed', grant('listed')]])
  globalThis.__coverIndex = async () => undefined
  globalThis.__coverFetch = async () => { throw new Error('batch failed') }
  const cache = authorizedThumbnails({ hasReady: () => true, acquireFrom: inner, invalidate() {}, clear() {} })
  const listed = cache.acquire(path('listed'), 'visible')
  const missing = cache.acquire(path('missing'), 'visible')
  try {
    const rejected = assert.rejects(missing.ready, /batch failed/)
    assert.equal(await listed.ready, 'blob:resident')
    await rejected
  } finally {
    listed.release(); missing.release()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing
  }
})


test('a cold listing shares one index even when storage is unavailable', async () => {
  const authorizedThumbnails = await loadCache()
  const ids = Array.from({ length: 40 }, (_, index) => `file${index}`)
  globalThis.__coverListing = new Map(ids.map(id => [id, grant(id)]))
  const reads = []
  globalThis.__coverIndex = async (requested) => { reads.push(requested); return undefined }
  globalThis.__coverFetch = async () => { throw new Error('listed tiles must not authorize again') }
  const cache = authorizedThumbnails({ hasReady: () => false, acquireFrom: inner, invalidate() {}, clear() {} })
  const leases = ids.map(id => cache.acquire(path(id), 'visible'))
  try {
    assert.deepEqual(await Promise.all(leases.map(lease => lease.ready)), ids.map(() => 'blob:resident'))
    assert.deepEqual(reads, [ids])
  } finally {
    for (const lease of leases) lease.release()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing
  }
})


test('cold listed grants pass the same snapshot to every cover read', async () => {
  const authorizedThumbnails = await loadCache()
  const ids = ['one', 'two', 'three']
  const snapshot = { binding: 'session', scope: 'scope', epoch: 'epoch', revisions: new Map(ids.map(id => [id, 'a'.repeat(64)])) }
  globalThis.__coverListing = new Map(ids.map(id => [id, grant(id)]))
  const reads = [], prepared = []
  globalThis.__coverIndex = async requested => { reads.push(requested); return snapshot }
  globalThis.__coverPrepare = (cover, context) => prepared.push({ id: cover.id, snapshot: context.snapshot })
  globalThis.__coverFetch = async () => { throw new Error('unexpected authorization') }
  const cache = authorizedThumbnails({ hasReady: () => false, acquireFrom: inner, invalidate() {}, clear() {} })
  const leases = ids.map(id => cache.acquire(path(id), 'visible'))
  try {
    await Promise.all(leases.map(lease => lease.ready))
    assert.deepEqual(reads, [ids])
    assert.deepEqual(prepared.map(item => item.id), ids)
    assert.ok(prepared.every(item => item.snapshot === snapshot))
  } finally {
    for (const lease of leases) lease.release()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing; delete globalThis.__coverPrepare
  }
})


test('warm revision changes retain a fenced snapshot for later denial', async () => {
  const authorizedThumbnails = await loadCache()
  const oldRevision = 'a'.repeat(64), newRevision = 'd'.repeat(64)
  const firstSnapshot = { binding: 'session', scope: 'scope', epoch: 'epoch', revisions: new Map() }
  const nextSnapshot = { ...firstSnapshot, revisions: new Map([['file', oldRevision]]) }
  let reads = 0, response = grant('file')
  const discarded = [], prepared = [], resident = new Set()
  globalThis.__coverListing = new Map()
  globalThis.__coverIndex = async () => ++reads === 1 ? firstSnapshot : nextSnapshot
  globalThis.__coverFetch = async () => ({ items: [response] })
  globalThis.__coverDiscard = async (...args) => { discarded.push(args) }
  globalThis.__coverPrepare = (cover, context) => prepared.push({ revision: cover.revision, snapshot: context.snapshot })
  const cache = authorizedThumbnails({
    hasReady: key => resident.has(key),
    acquireFrom: key => { resident.add(key); return inner() },
    invalidate: () => resident.clear(), clear() {},
  })
  async function read() { const lease = cache.acquire(path('file'), 'visible'); try { return await lease.ready } finally { lease.release() } }
  try {
    assert.equal(await read(), 'blob:resident')
    assert.equal(reads, 1)
    response = { ...grant('file'), revision: newRevision }
    assert.equal(await read(), 'blob:resident')
    assert.equal(reads, 2, 'a changed receipt obtains a write-fencing snapshot')
    assert.ok(prepared[1].snapshot === nextSnapshot)
    response = { id: 'file', state: 'denied' }
    await assert.rejects(read(), /Thumbnail unavailable/)
    assert.equal(reads, 2, 'warm denial reuses the captured epoch')
    assert.equal(discarded.length, 1)
    assert.ok(discarded[0][0] === nextSnapshot)
    assert.deepEqual(discarded[0][1], { id: 'file', revision: newRevision })
  } finally {
    cache.clear()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing
    delete globalThis.__coverPrepare; delete globalThis.__coverDiscard
  }
})

test('an expired session discards the listing grant and uses the authorized batch', async () => {
  const authorizedThumbnails = await loadCache()
  globalThis.__coverListing = new Map([['file', grant('file')]])
  globalThis.__coverFresh = false
  globalThis.__coverIndex = async () => undefined
  let calls = 0
  globalThis.__coverFetch = async () => { calls++; globalThis.__coverFresh = true; return { items: [grant('file')] } }
  const cache = authorizedThumbnails({ hasReady: () => true, acquireFrom: inner, invalidate() {}, clear() {} })
  const lease = cache.acquire(path('file'), 'visible')
  try { assert.equal(await lease.ready, 'blob:resident'); assert.equal(calls, 1) }
  finally {
    lease.release(); cache.clear()
    delete globalThis.__coverFresh; delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing
  }
})


test('a stale denial for an old version does not evict a newer resident revision', async () => {
  const authorizedThumbnails = await loadCache()
  const newVersion = 'e'.repeat(64)
  const fresh = { ...grant('file'), version: newVersion }
  const snapshot = { binding: 'session', scope: 'scope', epoch: 'epoch', revisions: new Map() }
  globalThis.__coverListing = new Map([['file', fresh]])
  globalThis.__coverIndex = async () => snapshot
  globalThis.__coverFetch = async () => ({ items: [{ id: 'file', state: 'denied', stale: true }] })
  let invalidations = 0, discards = 0
  globalThis.__coverDiscard = async () => { discards++ }
  const resident = new Set()
  const cache = authorizedThumbnails({ hasReady: key => resident.has(key),
    acquireFrom: key => { resident.add(key); return inner() }, invalidate() { invalidations++; resident.clear() }, clear() {} })
  const current = cache.acquire(`/files/file/thumbnail?v=${newVersion}`, 'visible')
  try {
    assert.equal(await current.ready, 'blob:resident')
    const stale = cache.acquire(path('file'), 'visible')
    try { await assert.rejects(stale.ready, /Thumbnail changed/) } finally { stale.release() }
    assert.equal(invalidations, 0)
    assert.equal(discards, 0)
    assert.ok(cache.hasReady(`/files/file/thumbnail?v=${newVersion}`))
  } finally {
    current.release(); cache.clear()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing; delete globalThis.__coverDiscard
  }
})


test('a delayed discard cannot restart an older resolved thumbnail after a new grant', async () => {
  const authorizedThumbnails = await loadCache()
  const snapshot = { binding: 'session', scope: 'scope', epoch: 'epoch', revisions: new Map() }
  globalThis.__coverListing = new Map()
  globalThis.__coverIndex = async () => snapshot
  let response = grant('file'), unblock, markStarted
  const started = new Promise(resolve => { markStarted = resolve })
  globalThis.__coverFetch = async () => ({ items: [response] })
  globalThis.__coverDiscard = () => { markStarted(); return new Promise(resolve => { unblock = resolve }) }
  const resident = new Set()
  const cache = authorizedThumbnails({ hasReady: key => resident.has(key),
    acquireFrom: key => { resident.add(key); return inner() }, invalidate() { resident.clear() }, clear() {} })
  const first = cache.acquire(path('file'), 'visible')
  let old, current
  try {
    assert.equal(await first.ready, 'blob:resident'); first.release()
    response = { id: 'file', version, state: 'resolve' }
    old = cache.acquire(path('file'), 'visible')
    const rejected = assert.rejects(old.ready, { name: 'AbortError' })
    await started
    response = { ...grant('file'), revision: 'd'.repeat(64) }
    current = cache.acquire(path('file'), 'visible')
    assert.equal(await current.ready, 'blob:resident')
    unblock()
    await rejected
  } finally {
    unblock?.(); first.release(); old?.release(); current?.release(); cache.clear()
    delete globalThis.__coverIndex; delete globalThis.__coverFetch; delete globalThis.__coverListing; delete globalThis.__coverDiscard
  }
})
