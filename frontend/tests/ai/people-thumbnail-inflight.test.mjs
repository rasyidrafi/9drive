import assert from 'node:assert/strict'
import { afterEach, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const entry = 'people-inflight-entry'
const src = fileURLToPath(new URL('../../src', import.meta.url))
const bundle = await build({
  configFile: false, envFile: false, mode: 'ai', logLevel: 'warn', resolve: { alias: { '@': src } },
  plugins: [{ name: entry, resolveId: id => id === entry ? `\0${entry}` : null,
    load: id => id === `\0${entry}` ? `
      export { createThumbnailCache, isFaceThumbnailPath, hasReadyThumbnail, acquirePeopleThumbnail, clearPeopleThumbnails } from '@/lib/thumbnail-cache';
      export { authorizedPeopleThumbnails } from '@/lib/people-thumbnail-authorize';
      export { beginPeopleThumbnailListing, acceptPeopleThumbnailListing } from '@/lib/people-thumbnail-listing';
      export { scheduleThumbnail } from '@/lib/thumbnail-queue';
      export { setAuthSession, getSessionId } from '@/lib/auth';
      export { bindThumbnailSession, canReuseSession } from '@/lib/thumbnail-policy';` : null }],
  build: { write: false, lib: { entry, formats: ['es'] }, rollupOptions: { input: entry, output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const mod = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
const id = 'a'.repeat(64)
const other = 'b'.repeat(64)
const revision = 'c'.repeat(64)
const webp = Buffer.from('524946461600000057454250565038580a00000000000000070000070000', 'hex')
const digest = createHash('sha256').update(webp).digest('hex')
const facePath = (id, query = '') => `/system/ai/people/faces/${id}/thumbnail${query}`
const ready = ({ known, ...item }) => ({ ...item, state: 'ready', revision, bytes: webp.length, digest, ...(known === revision ? { cached: true } : { local: true }) })
const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}
const json = value => Response.json(value)
function binary(items) {
  const header = Buffer.alloc(items.length * 4)
  for (let index = 0; index < items.length; index++) header.writeUInt32BE(webp.length, index * 4)
  return new Response(Buffer.concat([header, ...items.map(() => webp)]), { headers: { 'content-type': 'application/octet-stream' } })
}
async function until(condition) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (condition()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  throw new Error('Expected thumbnail request did not start')
}
function token(id, seconds = 3600, owner = 'owner') {
  const payload = Buffer.from(JSON.stringify({ sub: owner, sid: id, exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url')
  return `x.${payload}.x`
}
function session(id, seconds = 3600, owner = 'owner') {
  mod.setAuthSession({ accessToken: token(id, seconds, owner), sessionId: id, user: { id: owner, role: 'admin', status: 'active' } })
  mod.bindThumbnailSession()
}

const previous = new Map()
function replaceGlobal(name, value) {
  if (!previous.has(name)) previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name))
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
}
afterEach(() => {
  for (const [name, descriptor] of previous) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  }
  previous.clear()
})
function setup(handler) {
  const storage = new Map()
  replaceGlobal('localStorage', { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) })
  const requests = []
  replaceGlobal('fetch', async (input, options) => {
    options.signal?.throwIfAborted()
    const path = new URL(String(input), 'http://localhost').pathname
    const items = options.body ? JSON.parse(options.body).items : undefined
    const request = { path, items, signal: options.signal, headers: new Headers(options.headers), credentials: options.credentials, redirect: options.redirect }
    requests.push(request)
    if (handler) return await handler(request)
    if (path.endsWith('/faces/thumbnails')) return json({ items: items.map(ready) })
    if (path.endsWith('/faces/thumbnail-bytes')) return binary(items)
    throw new Error(`Unexpected request: ${path}`)
  })
  session('one')
  let counter = 0
  const revoked = []
  const memory = mod.createThumbnailCache({
    schedule: mod.scheduleThumbnail, endpoint: 'face', reuse: true, canReuse: mod.canReuseSession, sessionId: mod.getSessionId,
    joinInflight: mod.isFaceThumbnailPath, maxBytes: 1_000_000, maxEntries: 100, profileEdge: 192,
    createUrl: () => `blob:face-${++counter}`, revokeUrl: url => revoked.push(url),
    createImage: () => ({ naturalWidth: 8, naturalHeight: 8, decode: async () => {}, removeAttribute() {} }),
  })
  return { requests, revoked, memory, cache: mod.authorizedPeopleThumbnails(memory) }
}
const authorizations = ctx => ctx.requests.filter(item => item.path.endsWith('/faces/thumbnails'))
const bytesReads = ctx => ctx.requests.filter(item => item.path.endsWith('/faces/thumbnail-bytes'))

test('listing grants and resident faces require fresh authorization but no repeated image bytes', async () => {
  const ctx = setup()
  try {
    const ticket = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(ticket, { values: [ready({ id, ignored: false })], allowed: [{ id, ignored: false }] })
    const first = ctx.cache.acquire(facePath(id), 'visible')
    const firstUrl = await first.ready
    first.release()
    assert.equal(authorizations(ctx).length, 0)
    assert.equal(bytesReads(ctx).length, 1)
    const warm = ctx.cache.acquire(facePath(id), 'visible')
    assert.equal(await warm.ready, firstUrl)
    assert.equal(authorizations(ctx).length, 1)
    assert.equal(authorizations(ctx)[0].items[0].known, revision)
    assert.equal(bytesReads(ctx).length, 1)
    assert.equal(authorizations(ctx)[0].headers.get('authorization')?.startsWith('Bearer '), true)
    warm.release()
  } finally { ctx.cache.clear() }
})

test('overlapping requests coalesce in-flight authorization and cancellation is per subscriber', async () => {
  const gate = deferred()
  const ctx = setup(async request => request.path.endsWith('/faces/thumbnails') ? await gate.promise : binary(request.items))
  try {
    const first = ctx.cache.acquire(facePath(id), 'prefetch')
    await until(() => authorizations(ctx).length === 1)
    const second = ctx.cache.acquire(facePath(id), 'visible')
    first.release()
    await assert.rejects(first.ready, { name: 'AbortError' })
    assert.equal(authorizations(ctx)[0].signal.aborted, false)
    gate.resolve(json({ items: [ready({ id, ignored: false })] }))
    assert.match(await second.ready, /^blob:face-/)
    assert.equal(authorizations(ctx).length, 1)
    assert.equal(bytesReads(ctx).length, 1)
    second.release()
  } finally { ctx.cache.clear() }
})

test('a new resolve grant does not cancel an existing individual fallback subscriber', async () => {
  const gate = deferred()
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnails')) return json({ items: request.items.map(item => ({ ...item, state: 'resolve' })) })
    return await gate.promise
  })
  try {
    const first = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => ctx.requests.some(item => item.path.endsWith('/thumbnail')))
    const second = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => authorizations(ctx).length === 2)
    await new Promise(resolve => setTimeout(resolve, 5))
    const reads = ctx.requests.filter(item => item.path.endsWith('/thumbnail'))
    assert.equal(reads.length, 1)
    assert.equal(reads[0].signal.aborted, false)
    gate.resolve(new Response(webp, { headers: { 'content-type': 'image/webp' } }))
    const [firstUrl, secondUrl] = await Promise.all([first.ready, second.ready])
    assert.equal(firstUrl, secondUrl)
    first.release(); second.release()
  } finally { ctx.cache.clear() }
})

test('a newer denial fences an older delayed grant and never transfers bytes', async () => {
  const gate = deferred()
  let count = 0
  const ctx = setup(async request => {
    if (!request.path.endsWith('/faces/thumbnails')) throw new Error('Unexpected image read')
    if (++count === 1) return await gate.promise
    return json({ items: [{ id, ignored: false, state: 'denied' }] })
  })
  try {
    const old = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => count === 1)
    const ticket = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(ticket, { values: undefined, allowed: [{ id, ignored: false }] })
    const newer = ctx.cache.acquire(facePath(id), 'visible')
    await assert.rejects(newer.ready, /unavailable/)
    gate.resolve(json({ items: [ready({ id, ignored: false })] }))
    await assert.rejects(old.ready, { name: 'AbortError' })
    assert.equal(bytesReads(ctx).length, 0)
  } finally { ctx.cache.clear() }
})

test('a later denial cancels an already-started resolve fallback', async () => {
  const gate = deferred()
  let count = 0
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnails')) {
      count++
      return json({ items: request.items.map(item => ({ ...item, state: count === 1 ? 'resolve' : 'denied' })) })
    }
    return await gate.promise
  })
  try {
    const old = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => ctx.requests.some(item => item.path.endsWith('/thumbnail')))
    const pending = assert.rejects(old.ready, { name: 'AbortError' })
    const newer = ctx.cache.acquire(facePath(id), 'visible')
    await assert.rejects(newer.ready, /unavailable/)
    await pending
    assert.equal(ctx.requests.find(item => item.path.endsWith('/thumbnail')).signal.aborted, true)
    gate.resolve(new Response(webp, { headers: { 'content-type': 'image/webp' } }))
  } finally { ctx.cache.clear() }
})

test('ignored and frame identities are exact and targeted invalidation spares other faces', async () => {
  const ctx = setup()
  try {
    const base = ctx.cache.acquire(facePath(id), 'visible')
    const frame = ctx.cache.acquire(facePath(id, '?frame=3&ignored=1'), 'visible')
    const unrelated = ctx.cache.acquire(facePath(other), 'visible')
    const urls = await Promise.all([base.ready, frame.ready, unrelated.ready])
    assert.equal(new Set(urls).size, 3)
    const items = authorizations(ctx).flatMap(item => item.items)
    assert.deepEqual(items, [{ id, ignored: false }, { id, ignored: true, frame: 3 }, { id: other, ignored: false }])
    let unrelatedInvalidated = false
    void unrelated.invalidated.then(() => { unrelatedInvalidated = true })
    ctx.cache.invalidate(id)
    await Promise.all([base.invalidated, frame.invalidated])
    assert.equal(unrelatedInvalidated, false)
    assert.ok(ctx.revoked.includes(urls[0]))
    assert.ok(ctx.revoked.includes(urls[1]))
    unrelated.release()
  } finally { ctx.cache.clear() }
})

test('session changes isolate pending grants and authenticated RAM', async () => {
  const gate = deferred()
  let count = 0
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnail-bytes')) return binary(request.items)
    if (++count === 1) return await gate.promise
    return json({ items: request.items.map(ready) })
  })
  try {
    const old = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => count === 1)
    session('two')
    const current = ctx.cache.acquire(facePath(id), 'visible')
    assert.match(await current.ready, /^blob:face-/)
    gate.resolve(json({ items: [ready({ id, ignored: false })] }))
    await assert.rejects(old.ready, { name: 'AbortError' })
    assert.equal(count, 2)
    current.release()
  } finally { ctx.cache.clear() }
})

test('only canonical 64-hex face paths and supported variants enter the grant flow', () => {
  assert.equal(mod.isFaceThumbnailPath(facePath(id)), true)
  assert.equal(mod.isFaceThumbnailPath(facePath(id, '?frame=4&ignored=1')), true)
  for (const path of [facePath('not-a-hash'), facePath(id, '?ignored=0'), facePath(id, '?frame=-1'), facePath(id, '?frame=01'),
    facePath(id, '?ignored=1&ignored=1'), facePath(id, '?revision=c'), facePath(id, '#fragment'), '/files/file/thumbnail']) {
    assert.equal(mod.isFaceThumbnailPath(path), false, path)
  }
})


test('cancelling an unlisted group aborts its request even while a listed tile remains visible', async () => {
  const gate = deferred()
  const ctx = setup(async request => request.path.endsWith('/faces/thumbnails') ? await gate.promise : binary(request.items))
  try {
    const ticket = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(ticket, { values: [ready({ id, ignored: false })], allowed: [{ id, ignored: false }] })
    const listed = ctx.cache.acquire(facePath(id), 'visible')
    const pending = ctx.cache.acquire(facePath(other), 'visible')
    await until(() => authorizations(ctx).length === 1)
    assert.match(await listed.ready, /^blob:face-/)
    pending.release()
    await assert.rejects(pending.ready, { name: 'AbortError' })
    assert.equal(authorizations(ctx)[0].signal.aborted, true)
    gate.resolve(json({ items: [ready({ id: other, ignored: false })] }))
    listed.release()
  } finally { ctx.cache.clear() }
})

test('a malformed newer authorization cannot resurrect an older pending grant', async () => {
  const gate = deferred()
  let count = 0
  const ctx = setup(async request => {
    if (!request.path.endsWith('/faces/thumbnails')) throw new Error('Unexpected image read')
    if (++count === 1) return await gate.promise
    return json({ items: [{ id, ignored: false, state: 'ready', revision, bytes: 1, digest: 'invalid', local: true }] })
  })
  try {
    const old = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => count === 1)
    const ticket = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(ticket, { values: undefined, allowed: [{ id, ignored: false }] })
    const newer = ctx.cache.acquire(facePath(id), 'visible')
    await assert.rejects(newer.ready, /Invalid People thumbnail grant/)
    gate.resolve(json({ items: [ready({ id, ignored: false })] }))
    await assert.rejects(old.ready, { name: 'AbortError' })
    assert.equal(bytesReads(ctx).length, 0)
  } finally { ctx.cache.clear() }
})

test('non-AI bundle contains no People thumbnail endpoint', async () => {
  const name = 'people-core-boundary'
  const result = await build({
    configFile: false, envFile: false, mode: 'production', logLevel: 'warn', resolve: { alias: { '@': src } },
    plugins: [{ name, resolveId: source => source === name ? `\0${name}` : null,
      load: source => source === `\0${name}` ? `export { acquireThumbnail, acquirePeopleThumbnail, clearPeopleThumbnails } from '@/lib/thumbnail-cache'` : null }],
    build: { write: false, lib: { entry: name, formats: ['es'] }, rollupOptions: { input: name, output: { codeSplitting: false } } },
  })
  const files = Array.isArray(result) ? result[0].output : result.output
  const code = files.filter(item => item.type === 'chunk').map(item => item.code).join('')
  assert.doesNotMatch(code, /\/system\/ai\//)
})


test('proven nonlocal miss uses a verified direct GET and the next authorization sends only a real RAM hint', async () => {
  const url = 'https://storage.example/face-direct?X-Amz-Signature=abc&versionId=1'
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnails')) return json({ items: request.items.map(item => {
      if (item.known) return ready(item)
      const { local: _local, ...receipt } = ready(item)
      return { ...receipt, url }
    }) })
    if (request.path === '/face-direct') return new Response(webp, { headers: { 'content-type': 'image/webp' } })
    throw new Error('Unexpected server request')
  })
  try {
    const first = ctx.cache.acquire(facePath(id), 'visible')
    const firstUrl = await first.ready
    first.release()
    assert.equal(authorizations(ctx)[0].items[0].known, undefined)
    assert.equal(bytesReads(ctx).length, 0)
    assert.equal(ctx.requests.filter(item => item.path === facePath(id)).length, 0)
    const direct = ctx.requests.find(item => item.path === '/face-direct')
    assert.equal(direct.credentials, 'omit')
    assert.equal(direct.redirect, 'error')
    assert.equal(direct.headers.has('authorization'), false)
    const warm = ctx.cache.acquire(facePath(id), 'visible')
    assert.equal(await warm.ready, firstUrl)
    warm.release()
    assert.equal(authorizations(ctx)[1].items[0].known, revision)
    assert.equal(ctx.requests.filter(item => item.path === '/face-direct').length, 1)
  } finally { ctx.cache.clear() }
})

test('a cached reply requires the exact known receipt, and eviction falls back to an authorized individual read', async () => {
  const gate = deferred()
  let batches = 0
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnails')) {
      batches++
      if (batches === 1) return json({ items: request.items.map(ready) })
      if (batches === 2) return await gate.promise
      return json({ items: request.items.map(item => ({ ...ready(item), digest: 'd'.repeat(64) })) })
    }
    if (request.path.endsWith('/faces/thumbnail-bytes')) return binary(request.items)
    if (request.path === facePath(id)) return new Response(webp, { headers: { 'content-type': 'image/webp' } })
    throw new Error('Unexpected request')
  })
  try {
    const first = ctx.cache.acquire(facePath(id), 'visible')
    await first.ready
    first.release()
    const evicted = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => batches === 2)
    assert.equal(authorizations(ctx)[1].items[0].known, revision)
    ctx.memory.invalidateFaceVariant({ id, ignored: false })
    gate.resolve(json({ items: authorizations(ctx)[1].items.map(ready) }))
    await evicted.ready
    evicted.release()
    assert.equal(ctx.requests.filter(item => item.path === facePath(id)).length, 1)
    await assert.rejects(ctx.cache.acquire(facePath(id), 'visible').ready, /Invalid cached People thumbnail authorization/)
    assert.equal(ctx.requests.filter(item => item.path === facePath(id)).length, 1)
  } finally { ctx.cache.clear() }
})

test('cached grants without an actual same-session resident hint fail closed', async () => {
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnails')) {
      assert.equal(request.items[0].known, undefined)
      const { local: _local, ...receipt } = ready(request.items[0])
      return json({ items: [{ ...receipt, cached: true }] })
    }
    throw new Error('Unexpected image read')
  })
  try {
    await assert.rejects(ctx.cache.acquire(facePath(id), 'visible').ready, /Invalid cached People thumbnail authorization/)
    assert.equal(ctx.requests.length, 1)
  } finally { ctx.cache.clear() }
})


test('RAM hints are exact to the face variant and current session', async () => {
  const ctx = setup()
  try {
    const base = ctx.cache.acquire(facePath(id), 'visible')
    await base.ready
    base.release()
    const frame = ctx.cache.acquire(facePath(id, '?frame=3&ignored=1'), 'visible')
    await frame.ready
    frame.release()
    const warmFrame = ctx.cache.acquire(facePath(id, '?frame=3&ignored=1'), 'visible')
    await warmFrame.ready
    warmFrame.release()
    assert.equal(authorizations(ctx)[0].items[0].known, undefined)
    assert.equal(authorizations(ctx)[1].items[0].known, undefined)
    assert.equal(authorizations(ctx)[2].items[0].known, revision)
    session('two')
    const changedSession = ctx.cache.acquire(facePath(id), 'visible')
    await changedSession.ready
    changedSession.release()
    assert.equal(authorizations(ctx)[3].items[0].known, undefined)
  } finally { ctx.cache.clear() }
})


test('new denial cancels an already-started direct People read without an individual fallback', async () => {
  const gate = deferred()
  let batches = 0
  const url = 'https://storage.example/face-direct?X-Amz-Signature=abc&versionId=1'
  const ctx = setup(async request => {
    if (request.path.endsWith('/faces/thumbnails')) {
      batches++
      if (batches > 1) return json({ items: request.items.map(({ id, ignored, frame }) => ({ id, ignored, ...(frame === undefined ? {} : { frame }), state: 'denied' })) })
      const { local: _local, ...receipt } = ready(request.items[0])
      return json({ items: [{ ...receipt, url }] })
    }
    if (request.path === '/face-direct') return await gate.promise
    throw new Error('Unexpected individual read')
  })
  try {
    const old = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => ctx.requests.some(item => item.path === '/face-direct'))
    const rejected = assert.rejects(old.ready, { name: 'AbortError' })
    const newer = ctx.cache.acquire(facePath(id), 'visible')
    await assert.rejects(newer.ready, /unavailable/)
    await rejected
    assert.equal(ctx.requests.find(item => item.path === '/face-direct').signal.aborted, true)
    assert.equal(ctx.requests.filter(item => item.path === facePath(id)).length, 0)
    gate.resolve(new Response(webp))
  } finally { ctx.cache.clear() }
})


test('expired JWT discards listing and RAM hints, refreshes, then freshly authorizes before reuse', async () => {
  const refresh = deferred()
  let batchCount = 0
  const ctx = setup(async request => {
    if (request.path.endsWith('/auth/refresh')) return await refresh.promise
    if (request.path.endsWith('/faces/thumbnails')) {
      if (batchCount++ === 0) return new Response(null, { status: 401 })
      return json({ items: request.items.map(ready) })
    }
    if (request.path.endsWith('/faces/thumbnail-bytes')) return binary(request.items)
    throw new Error('Unexpected image read')
  })
  try {
    const listed = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(listed, { values: [ready({ id, ignored: false })], allowed: [{ id, ignored: false }] })
    const first = ctx.cache.acquire(facePath(id), 'visible')
    const residentUrl = await first.ready
    first.release()
    assert.equal(ctx.cache.hasReady(facePath(id)), true)
    const stale = mod.beginPeopleThumbnailListing()
    mod.acceptPeopleThumbnailListing(stale, { values: [ready({ id, ignored: false })], allowed: [{ id, ignored: false }] })
    session('one', -10)
    assert.equal(ctx.cache.hasReady(facePath(id)), false)
    const next = ctx.cache.acquire(facePath(id), 'visible')
    await until(() => ctx.requests.some(item => item.path.endsWith('/auth/refresh')))
    assert.equal(authorizations(ctx).length, 1)
    assert.equal(authorizations(ctx)[0].items[0].known, undefined)
    assert.equal(bytesReads(ctx).length, 1)
    refresh.resolve(json({ accessToken: token('one') }))
    assert.equal(await next.ready, residentUrl)
    next.release()
    assert.equal(authorizations(ctx).length, 2)
    assert.equal(authorizations(ctx)[1].items[0].known, undefined)
    assert.equal(bytesReads(ctx).length, 1)
    assert.equal(ctx.cache.hasReady(facePath(id)), true)
    const again = ctx.cache.acquire(facePath(id), 'visible')
    await again.ready
    again.release()
    assert.equal(authorizations(ctx).length, 3, 'expired listing grant was discarded')
  } finally { ctx.cache.clear() }
})

test('account or session change during refresh aborts People authorization before replay or bytes', async () => {
  for (const change of [() => session('two'), () => session('one', 3600, 'other')]) {
    const refresh = deferred()
    const ctx = setup(async request => {
      if (request.path.endsWith('/auth/refresh')) return await refresh.promise
      if (request.path.endsWith('/faces/thumbnails')) return new Response(null, { status: 401 })
      throw new Error('Unexpected image read')
    })
    try {
      session('one', -10)
      const lease = ctx.cache.acquire(facePath(id), 'visible')
      const rejected = assert.rejects(lease.ready)
      await until(() => ctx.requests.some(item => item.path.endsWith('/auth/refresh')))
      change()
      refresh.resolve(json({ accessToken: token('one') }))
      await rejected
      assert.equal(authorizations(ctx).length, 1)
      assert.equal(bytesReads(ctx).length, 0)
      assert.equal(authorizations(ctx)[0].signal.aborted, true)
    } finally { ctx.cache.clear() }
  }
})

test('global viewport readiness probes exact People variants without granting access', async () => {
  const ctx = setup()
  replaceGlobal('Image', class {
    naturalWidth = 8
    naturalHeight = 8
    async decode() {}
    removeAttribute() {}
  })
  try {
    const framePath = facePath(id, '?frame=3&ignored=1')
    assert.equal(mod.hasReadyThumbnail(framePath), false)
    const first = mod.acquirePeopleThumbnail(framePath, 'visible')
    await first.ready
    first.release()
    assert.equal(mod.hasReadyThumbnail(framePath), true)
    assert.equal(mod.hasReadyThumbnail(facePath(id)), false)
    assert.equal(mod.hasReadyThumbnail(facePath(id, '?frame=4&ignored=1')), false)
    const count = authorizations(ctx).length
    const again = mod.acquirePeopleThumbnail(framePath, 'visible')
    await again.ready
    again.release()
    assert.equal(authorizations(ctx).length, count + 1, 'a readiness probe never replaces fresh authorization')
    session('one', -10)
    assert.equal(mod.hasReadyThumbnail(framePath), false)
    session('two')
    assert.equal(mod.hasReadyThumbnail(framePath), false)
  } finally { mod.clearPeopleThumbnails(); ctx.cache.clear() }
})
