import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const base = 'https://drive.invalid'
const storage = 'https://storage.invalid'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

async function buildClient() {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(new URL('./thumbnail-storage-client.mjs', import.meta.url))],
    target: 'browser', format: 'esm',
    define: { 'import.meta.env': JSON.stringify({ PROD: true, MODE: 'ai' }) },
  })
  assert.ok(result.success)
  return await result.outputs[0].text()
}

async function mock(context, image) {
  const client = await buildClient()
  const state = { batches: [], reads: [], fallback: [], denied: new Set(), expired: new Set(), changed: new Set() }
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (url.origin === storage) {
      assert.equal(request.headers().authorization, undefined)
      assert.equal(request.headers().cookie, undefined)
      assert.equal(request.headers().referer, undefined)
      const id = path.slice(1)
      state.reads.push(id)
      if (id === 'slow') await state.gate
      return await route.fulfill({ status: state.expired.has(id) ? 403 : 200, contentType: 'image/webp', body: image,
        headers: { 'Access-Control-Allow-Origin': base, 'Cache-Control': 'private, no-store' } }).catch(() => {})
    }
    assert.equal(url.origin, base)
    if (path === '/') return await route.fulfill({ contentType: 'text/html', body: '<!doctype html><script type="module" src="/client"></script>' })
    if (path === '/client') return await route.fulfill({ contentType: 'text/javascript', body: client })
    if (path === '/favicon.ico') return await route.fulfill({ status: 204 })
    assert.ok(request.headers().authorization?.startsWith('Bearer fixture.'))
    if (path === '/api/files/batch/thumbnails') {
      const { items } = request.postDataJSON()
      state.batches.push(items)
      const grants = items.map(({ id, version, known }) => {
        if (state.denied.has(id)) return { id, state: 'denied' }
        const revision = hash(id + (state.changed.has(id) ? '-new' : ''))
        const ticket = known === revision ? { cached: true } :
          { url: storage + '/' + id + '?versionId=test&X-Amz-Signature=fixture' }
        return { id, state: 'ready', version, revision, bytes: image.length, digest: hash(image), ...ticket }
      })
      if (state.hold && items.some(item => item.id === state.hold.id)) {
        const hold = state.hold
        state.hold = undefined
        hold.started()
        await hold.gate
      }
      return await route.fulfill({ json: { items: grants } })
    }
    const match = /^\/api\/files\/([^/]+)\/thumbnail$/.exec(path)
    assert.ok(match)
    state.fallback.push(match[1])
    return await route.fulfill({ contentType: 'image/webp', body: image })
  })
  return state
}

async function open(context, mode) {
  const page = await context.newPage()
  if (mode === 'unavailable') await page.addInitScript(() => {
    Object.defineProperty(window, 'indexedDB', { value: undefined })
  })
  if (mode === 'full') await page.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'images') throw new DOMException('fixture', 'QuotaExceededError')
      return put.apply(this, args)
    }
  })
  await page.goto(base)
  await page.waitForFunction(() => !!window.covers)
  return page
}

async function checkIsolation(context, state) {
  const page = await open(context)
  await page.evaluate(() => covers.login('owner', 'fixture-session-one'))
  assert.deepEqual(await page.evaluate(() => covers.all(['one', 'one', 'two'])), [64,64,64])
  assert.equal(state.batches[0].length, 2)
  assert.deepEqual(state.reads.slice().sort(), ['one', 'two'])
  const first = await page.evaluate(() => covers.state())
  assert.equal(first.budget.count, 2)
  assert.doesNotMatch(JSON.stringify(first), /fixture-session|X-Amz|https:|Bearer|owner/)
  await page.reload()
  await page.evaluate(() => covers.resume('owner'))
  assert.equal(await page.evaluate(() => covers.read('one')), 64)
  assert.equal(state.reads.length, 2)
  assert.equal(state.batches.at(-1)[0].known, hash('one'))
  await page.evaluate(async () => { covers.clear(); await covers.corrupt('one') })
  assert.equal(await page.evaluate(() => covers.read('one')), 64)
  assert.deepEqual(state.fallback, ['one'])
  state.changed.add('one')
  assert.equal(await page.evaluate(() => covers.read('one')), 64)
  assert.equal(state.reads.length, 3)
  state.denied.add('one')
  assert.deepEqual(await page.evaluate(() => covers.all(['one', 'three'])), [404, 64])
  const next = await page.evaluate(() => covers.state())
  assert.deepEqual(next.keys, ['three','two'])
  assert.equal(next.budget.count, 2)
  state.expired.add('expired')
  assert.equal(await page.evaluate(() => covers.read('expired')), 64)
  assert.deepEqual(state.fallback, ['one', 'expired'])
  await page.evaluate(async () => {
    const write = await covers.lateWrite('two')
    covers.remove(['two'])
    await write()
  })
  assert.deepEqual((await page.evaluate(() => covers.state())).keys, ['expired','three'])
  await page.evaluate(async () => {
    const write = await covers.lateWrite('late')
    covers.login('other', 'fixture-session-two')
    await write()
  })
  assert.deepEqual((await page.evaluate(() => covers.state())).keys, [])
  assert.equal(await page.evaluate(() => covers.read('three')), 64)
  assert.equal(state.batches.at(-1)[0].known, undefined)
  await page.evaluate(() => covers.fill())
  assert.equal(await page.evaluate(() => covers.read('four')), 64)
  const trimmed = await page.evaluate(() => covers.state())
  assert.equal(trimmed.budget.count, 4096)
  assert.ok(!trimmed.keys.includes('lru-1') && trimmed.keys.includes('four'))
  const otherTab = await open(context)
  await otherTab.evaluate(() => covers.resume('other'))
  assert.equal(await otherTab.evaluate(() => covers.read('four')), 64)
  assert.equal(state.batches.at(-1)[0].known, hash('four'))
  const reloaded = otherTab.waitForEvent('load')
  await page.evaluate(() => covers.logout())
  await reloaded
  assert.equal(await otherTab.evaluate(() => localStorage.getItem('9drive.sessionId')), null)
  assert.equal((await otherTab.evaluate(() => covers.state())).keys.length, 0)
  await otherTab.close()
  await page.close()
}

async function checkLateAuthorization(context, state) {
  const page = await open(context)
  await page.evaluate(() => covers.login('owner', 'fixture-overlap'))
  for (const id of ['republished', 'revoked']) {
    let release
    const gate = new Promise(resolve => { release = resolve })
    const started = new Promise(resolve => { state.hold = { id, gate, started: resolve } })
    const earlier = page.evaluate(id => covers.read(id), id)
    await started
    if (id === 'revoked') state.denied.add(id)
    else state.changed.add(id)
    const expected = id === 'revoked' ? 404 : 64
    assert.equal(await page.evaluate(id => covers.read(id), id), expected)
    release()
    assert.equal(await earlier, 'AbortError')
    assert.equal(await page.evaluate(id => covers.read(id), id), expected)
    assert.equal(state.reads.filter(read => read === id).length, id === 'revoked' ? 0 : 1)
  }
  const stored = await page.evaluate(() => covers.state())
  assert.deepEqual(stored.keys, ['republished'])
  assert.equal(stored.records[0].revision, hash('republished-new'))
  await page.close()
}

async function checkLateRead(context, state) {
  const page = await open(context)
  await page.evaluate(() => covers.login('owner', 'fixture-session-three'))
  let release
  state.gate = new Promise(resolve => { release = resolve })
  const started = page.waitForRequest(request => new URL(request.url()).origin === storage && new URL(request.url()).pathname === '/slow')
  const result = page.evaluate(() => covers.all(['slow', 'fast']))
  await started
  const fast = await page.evaluate(() => covers.read('fast'))
  assert.equal(fast, 64)
  await page.evaluate(() => covers.logout())
  release()
  assert.deepEqual(await result, ['AbortError',64])
  assert.deepEqual((await page.evaluate(() => covers.state())).keys, [])
  await page.close()
}

export async function checkStorage(browser, image) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  try {
    const state = await mock(context, image)
    await checkIsolation(context, state)
    await checkLateAuthorization(context, state)
    await checkLateRead(context, state)
    for (const mode of ['unavailable','full']) {
      const page = await open(context, mode)
      await page.evaluate(() => covers.login('owner', 'fixture-session-four'))
      assert.equal(await page.evaluate(() => covers.read('offline-cache')), 64)
      if (mode === 'full') assert.equal((await page.evaluate(() => covers.state())).keys.length, 0)
      await page.close()
    }
    console.error('IndexedDB integrity, LRU, expiry, denial, concurrent delivery, logout, isolation and degraded storage passed')
  } finally { await context.close() }
}
