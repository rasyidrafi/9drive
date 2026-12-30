import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'vite'

const src = fileURLToPath(new URL('../../src', import.meta.url))
function findChromium() {
  for (const path of ['../../package.json', '../../../e2e/package.json', '../../../backend/package.json']) {
    const require = createRequire(new URL(path, import.meta.url))
    try {
      require.resolve('playwright-core')
      return require('playwright-core').chromium
    } catch (error) {
      if (error.code !== 'MODULE_NOT_FOUND') throw error
    }
  }
}

const chromium = findChromium()
const browserPath = chromium && [process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
  Bun.which('google-chrome'), Bun.which('chromium'), Bun.which('chromium-browser'), chromium.executablePath(),
].find(path => path && existsSync(path))
if (!chromium || !browserPath) console.warn('Skipping browser fixture: playwright-core or a local Chromium executable is unavailable')
const version = 'a'.repeat(64)
const faceId = 'b'.repeat(64)
const revision = 'c'.repeat(64)

test.skipIf(!chromium || !browserPath)('local replica listings, resident reauthorization and persistent covers in Chromium', async () => {
  const entry = `
    export { apiFetch } from '@/lib/api';
    export { setAuthSession } from '@/lib/auth';
    export { bindThumbnailSession } from '@/lib/thumbnail-policy';
    export { acquireThumbnail, acquirePeopleThumbnail } from '@/lib/thumbnail-cache';
    export { listFaces } from '@/modules/ai/people/api';
  `
  const bundled = await build({ configFile: false, envFile: false, mode: 'ai', logLevel: 'warn',
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify('/api') },
    resolve: { alias: { '@': src } },
    plugins: [{ name: 'fixture-entry', resolveId(id) { if (id.endsWith('/fixture-entry')) return '\0fixture-entry' }, load(id) { if (id === '\0fixture-entry') return entry } }],
    build: { write: false, lib: { entry: 'fixture-entry', formats: ['es'] }, rollupOptions: { output: { codeSplitting: false } } },
  })
  const output = Array.isArray(bundled) ? bundled[0].output : bundled.output
  const script = output.find(item => item.type === 'chunk').code
  let images = []
  let revoked = false
  const counts = new Map()
  const count = key => counts.get(key) ?? 0
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname
    if (path === '/') return new Response('<!doctype html><script type="module">import * as fixture from "/fixture.js"; window.fixture = fixture</script>', { headers: { 'content-type': 'text/html' } })
    if (path === '/fixture.js') return new Response(script, { headers: { 'content-type': 'text/javascript' } })
    if (path === '/setup') { images = (await req.json()).map(value => Buffer.from(value, 'base64')); return new Response('ok') }
    if (!path.startsWith('/api/')) return new Response('not found', { status: 404 })
    counts.set(path, count(path) + 1)
    const grant = (id, people = false) => ({ id, ...(people ? { ignored: false } : { version }), state: 'ready', revision,
      bytes: images[people ? 1 : 0].length, digest: createHash('sha256').update(images[people ? 1 : 0]).digest('hex'), local: true })
    const json = data => Response.json(data)
    if (path === '/api/gallery') return json({ files: [{ id: 'cover' }], thumbnailGrants: revoked ? [] : [grant('cover')] })
    if (path === '/api/system/ai/people/faces' && req.method === 'GET') return json({ items: [{ id: faceId, fileId: 'cover', profileId: 'profile', personId: null, confirmed: false, suggestion: null, alternative: null, skipped: false, date: '2025-01-01', slot: 0 }], total: 1, revision: 1, person: null, thumbnailGrants: revoked ? [] : [grant(faceId, true)] })
    if (path.endsWith('/thumbnails')) {
      const { items } = await req.json()
      const people = path.includes('/people/')
      return json({ items: items.map(item => revoked ? { ...item, state: 'denied' } : grant(item.id, people)) })
    }
    if (path.endsWith('/thumbnail-bytes')) {
      const { items } = await req.json()
      const body = revoked ? Buffer.alloc(0) : images[path.includes('/people/') ? 1 : 0]
      const header = Buffer.alloc(items.length * 4)
      for (let i = 0; i < items.length; i++) header.writeUInt32BE(body.length, i * 4)
      return new Response(Buffer.concat([header, ...items.map(() => body)]), { headers: { 'content-type': 'application/octet-stream' } })
    }
    return new Response('unexpected request', { status: 404 })
  } })
  let browser
  try {
    browser = await chromium.launch({ executablePath: browserPath, headless: true, args: ['--no-sandbox'] })
    const context = await browser.newContext()
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${server.port}/`)
    await page.waitForFunction(() => window.fixture)
    await page.evaluate(async () => {
      const images = []
      for (const color of ['#dd2169', '#237aee']) {
        const canvas = document.createElement('canvas'); canvas.width = 8; canvas.height = 7
        const ctx = canvas.getContext('2d'); ctx.fillStyle = color; ctx.fillRect(0, 0, 8, 7)
        const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/webp'))
        images.push(btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer()))))
      }
      await fetch('/setup', { method: 'POST', body: JSON.stringify(images) })
      const payload = btoa(JSON.stringify({ sub: 'owner', sid: 'session', exp: Math.floor(Date.now() / 1000) + 3600 }))
      window.fixture.setAuthSession({ accessToken: `x.${payload}.x`, sessionId: 'session', user: { id: 'owner', role: 'admin', status: 'active' } })
      window.fixture.bindThumbnailSession()
    })
    const coverPath = `/files/cover/thumbnail?v=${version}`
    const facePath = `/system/ai/people/faces/${faceId}/thumbnail`
    const listing = () => page.evaluate(async () => {
      await window.fixture.apiFetch('/gallery')
      await window.fixture.listFaces({ view: 'review', personId: null, offset: 0 })
    })
    const acquire = (kind, path) => page.evaluate(async ({ kind, path }) => {
      const lease = window.fixture[kind](path, 'visible')
      try { const url = await lease.ready; const response = await fetch(url); return Array.from(new Uint8Array(await response.arrayBuffer())) }
      finally { lease.release() }
    }, { kind, path })
    await listing()
    assert.deepEqual(Buffer.from(await acquire('acquireThumbnail', coverPath)), images[0])
    assert.deepEqual(Buffer.from(await acquire('acquirePeopleThumbnail', facePath)), images[1])
    const coverBytes = '/api/files/batch/thumbnail-bytes'
    const faceBytes = '/api/system/ai/people/faces/thumbnail-bytes'
    assert.equal(count(coverBytes), 1); assert.equal(count(faceBytes), 1)
    assert.deepEqual(Buffer.from(await acquire('acquireThumbnail', coverPath)), images[0])
    assert.deepEqual(Buffer.from(await acquire('acquirePeopleThumbnail', facePath)), images[1])
    assert.equal(count(coverBytes), 1); assert.equal(count(faceBytes), 1)
    assert.ok(count('/api/files/batch/thumbnails') >= 1)
    assert.ok(count('/api/system/ai/people/faces/thumbnails') >= 1)
    await page.waitForFunction(async () => {
      const db = await new Promise((resolve, reject) => { const r = indexedDB.open('9drive.private-covers'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      const records = await new Promise((resolve, reject) => { const r = db.transaction('images').objectStore('images').getAll(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      db.close(); return records.length === 1
    })
    const stored = await page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => { const r = indexedDB.open('9drive.private-covers'); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      const keys = await new Promise((resolve, reject) => { const r = db.transaction('images').objectStore('images').getAllKeys(); r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error) })
      db.close(); return keys
    })
    assert.deepEqual(stored, ['cover'], 'face crops must not enter persistent storage')
    await page.reload(); await page.waitForFunction(() => window.fixture)
    await page.evaluate(() => { const payload = btoa(JSON.stringify({ sub: 'owner', sid: 'session', exp: Math.floor(Date.now() / 1000) + 3600 })); window.fixture.setAuthSession({ accessToken: `x.${payload}.x`, sessionId: 'session', user: { id: 'owner', role: 'admin', status: 'active' } }); window.fixture.bindThumbnailSession() })
    await listing()
    assert.deepEqual(Buffer.from(await acquire('acquireThumbnail', coverPath)), images[0])
    assert.equal(count(coverBytes), 1, 'reload must use the IndexedDB cover')
    assert.deepEqual(Buffer.from(await acquire('acquirePeopleThumbnail', facePath)), images[1])
    assert.equal(count(faceBytes), 2, 'face crops are fetched again after reload')
    revoked = true
    await listing()
    await assert.rejects(acquire('acquireThumbnail', coverPath))
    await assert.rejects(acquire('acquirePeopleThumbnail', facePath))
    assert.equal(count(coverBytes), 1); assert.equal(count(faceBytes), 2)
    await context.close()
  } finally { await browser?.close(); server.stop(true) }
}, 30000)
