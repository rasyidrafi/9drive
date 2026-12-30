#!/usr/bin/env bun
// Isolated browser benchmark for authenticated thumbnail delivery and client reuse.
// Serves the built React app from frontend/dist and intercepts every /api request
// with deterministic synthetic data. No backend, database, provider or production
// resource is contacted.
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { performance } from 'node:perf_hooks'
import { parseArgs } from 'node:util'
import { arch, cpus, platform, release, totalmem } from 'node:os'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const require = createRequire(import.meta.url)

// Valid 64x64 WebP base for previews and the separate storage fixture.
const IMAGE_BYTES = Buffer.from('UklGRtwAAABXRUJQVlA4INAAAADQBwCdASpAAEAAPrVQn0s/pKKirAgD8BaJYjOBf/9YMTywgD/WhTgV9QHC/8/zxwpwFz3e///hgNYQ7D//8qngFnj/7QQaoAD+/tAY9vZB2thWG0CfMuaypqdJffYazMrbn9ukV2ls6LbUzGh8sTx0x0N+eIDl8l1+NYfpw36EgaLEOeQfebc8l1UH4zFpmS6Svnfi+CwQgySoEUsf3hz/FekScHbcI/kuqO7Y6ynYZwTUVl+Fj8jolWsDR6+Akp/pU7H+KiSICIQWYoAZ4QAA', 'base64')

const hash = value => createHash('sha256').update(value).digest('hex')
// Generate a bounded set of genuine, varied WebPs in an isolated offline browser.
async function fixtureImages(browser) {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' })
  try {
    const page = await context.newPage()
    const encoded = await page.evaluate(async () => {
      const sizes = [192, 256, 320, 384]
      const images = []
      for (let seed = 0; seed < 16; seed++) {
        const canvas = document.createElement('canvas')
        canvas.width = sizes[seed % sizes.length]
        canvas.height = sizes[Math.floor(seed / sizes.length)]
        const context = canvas.getContext('2d')
        const image = context.createImageData(canvas.width, canvas.height)
        let state = seed + 1
        for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
          state ^= state << 13; state ^= state >>> 17; state ^= state << 5
          const noise = (state >>> 24) & 63
          const stripe = ((x + seed * 11) >>> 4) % 2 ? 42 : 0
          const offset = (y * canvas.width + x) * 4
          image.data[offset] = (x * 2 + noise + stripe + seed * 13) % 256
          image.data[offset + 1] = (y * 2 + noise + seed * 19) % 256
          image.data[offset + 2] = (x + y + noise + stripe + seed * 29) % 256
          image.data[offset + 3] = 255
        }
        context.putImageData(image, 0, 0)
        const data = canvas.toDataURL('image/webp', 0.8)
        if (!data.startsWith('data:image/webp;base64,')) throw new Error('WebP encoding unavailable')
        images.push(data.slice('data:image/webp;base64,'.length))
      }
      return images
    })
    const images = encoded.map(value => Buffer.from(value, 'base64'))
    if (new Set(images.map(hash)).size !== images.length) throw new Error('Fixture WebPs must be distinct')
    return images
  } finally {
    await context.close()
  }
}
const SETTLE_MS = 100
const TIMEOUT_MS = 20000
const SCROLL_AWAY_PX = 1200
const GALLERY_API_LATENCY_MS = 8

const HELP = `Usage: bun e2e/thumbnail-bench.mjs [options]

  --app <dir>            9Drive app root (default: parent of this script's directory)
  --dist <dir>           Built frontend directory (default: <app>/frontend/dist)
  --out <file>           Write JSON report to a file
  --json                 Print JSON report to stdout instead of readable summary
  --items <n>            Synthetic gallery dataset size (default: 5100)
  --remounts <n>         Measured Gallery remounts per device (default: 4)
  --load-more-pages <n>  Gallery pages loaded by deep scroll (default: 3)
  --thumb-latency-ms <n> Fixed mock delay per thumbnail response (default: 25)
  --playwright <path>    playwright-core/playwright package or module path
  --chrome <path>        Chromium/Chrome executable path
  --check-files          Check windowing, selection, focus and last row in grid and list
  --check-storage        Exercise real IndexedDB, logout, integrity and fallback in a fresh context
  --skip-mobile          Skip the mobile viewport pass
  --help                 Show this help

Build the app first with "cd frontend && bun run build" (default /api base).
Thumbnail responses are mocked as Cache-Control: private, no-store, so repeat
network counts reflect the app's client cache rather than the HTTP cache.`

let args
try {
  args = parseArgs({
    allowPositionals: false,
    options: {
      app: { type: 'string' },
      dist: { type: 'string' },
      out: { type: 'string' },
      json: { type: 'boolean', default: false },
      items: { type: 'string', default: '5100' },
      remounts: { type: 'string', default: '4' },
      'load-more-pages': { type: 'string', default: '3' },
      'thumb-latency-ms': { type: 'string', default: '25' },
      playwright: { type: 'string' },
      chrome: { type: 'string' },
      'check-files': { type: 'boolean', default: false },
      'check-storage': { type: 'boolean', default: false },
      'skip-mobile': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  }).values
} catch (error) {
  console.error(error.message)
  console.error(HELP)
  process.exit(2)
}
if (args.help) {
  console.log(HELP)
  process.exit(0)
}

function integer(value, name, min) {
  const number = Number(value)
  if (!Number.isInteger(number) || number < min) throw new Error(`${name} must be an integer >= ${min}`)
  return number
}

const config = {
  distDir: resolve(args.dist ?? join(args.app ?? join(__dirname, '..'), 'frontend', 'dist')),
  items: integer(args.items, '--items', 2),
  remounts: integer(args.remounts, '--remounts', 1),
  loadMorePages: integer(args['load-more-pages'], '--load-more-pages', 1),
  thumbLatencyMs: integer(args['thumb-latency-ms'], '--thumb-latency-ms', 0),
  checkFiles: Boolean(args['check-files']),
  skipMobile: Boolean(args['skip-mobile']),
}
if (!existsSync(join(config.distDir, 'index.html'))) {
  console.error(`Built app not found at ${config.distDir}/index.html. Run "cd frontend && bun run build" first.`)
  process.exit(2)
}

function loadPlaywright(requested) {
  let lastError
  for (const candidate of [requested, process.env.PLAYWRIGHT_MODULE, 'playwright-core', 'playwright'].filter(Boolean)) {
    try {
      return require(candidate.startsWith('/') || candidate.startsWith('.') ? resolve(candidate) : candidate)
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`Unable to load playwright-core. Pass --playwright <path>. ${lastError?.message ?? ''}`)
}

function findChrome(requested) {
  for (const candidate of [requested, process.env.CHROME_PATH, '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'].filter(Boolean)) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json',
}

function serveStatic(root) {
  const server = createServer((request, response) => {
    try {
      let pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname)
      if (pathname === '/') pathname = '/index.html'
      const target = resolve(root, `.${pathname}`)
      if (target !== root && !target.startsWith(`${root}${sep}`)) {
        response.writeHead(403).end('Forbidden')
        return
      }
      let file = target
      let stat = existsSync(file) ? statSync(file) : undefined
      if (!stat?.isFile()) {
        if (extname(pathname)) {
          response.writeHead(404).end('Not found')
          return
        }
        file = join(root, 'index.html')
        stat = statSync(file)
      }
      response.writeHead(200, {
        'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'Content-Length': String(stat.size),
        'Cache-Control': 'no-store',
      })
      response.end(readFileSync(file))
    } catch {
      response.writeHead(500).end('Server error')
    }
  })
  return new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      done({ origin: `http://127.0.0.1:${port}`, close: () => new Promise(end => server.close(end)) })
    })
  })
}

function distStats(root) {
  const result = { files: 0, totalBytes: 0, jsBytes: 0, cssBytes: 0 }
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const bytes = statSync(full).size
        result.files++
        result.totalBytes += bytes
        if (entry.name.endsWith('.js')) result.jsBytes += bytes
        if (entry.name.endsWith('.css')) result.cssBytes += bytes
      }
    }
  }
  walk(root)
  return result
}

function jwt(subject) {
  const part = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: subject, exp: 4102444800, iat: 1700000000 })}.ZHVtbXktc2lnbmF0dXJl`
}

const owner = { id: 'bench-owner', name: 'Bench Owner', email: 'bench@example.invalid', role: 'user' }
const accessToken = jwt(owner.id)
const sessionId = 'bench-session'
const media = Array.from({ length: config.items }, (_, index) => {
  const id = `bench-media-${String(index).padStart(5, '0')}`
  const video = index % 5 === 4
  const createdAt = new Date(Date.parse('2025-01-01T00:00:00.000Z') - index * 3600_000).toISOString()
  return {
    id,
    name: `${video ? 'VID' : 'IMG'}_${String(index).padStart(5, '0')}.${video ? 'mp4' : 'jpg'}`,
    mimeType: video ? 'video/mp4' : 'image/jpeg',
    sizeBytes: String(120_000 + (index % 97) * 4096),
    createdAt, capturedAt: createdAt, galleryAt: createdAt,
    starred: index % 29 === 0, folderId: null,
    connectedAccount: { email: 'bench-storage@example.invalid', provider: 's3' },
    folder: null,
    thumbnailVersion: hash(id),
  }
})
const docs = [
  { id: 'bench-doc-pdf', name: 'specification.pdf', mimeType: 'application/pdf', sizeBytes: '42000', createdAt: '2025-01-01T00:00:00.000Z', folderId: null, connectedAccount: { email: 'bench-storage@example.invalid', provider: 's3' }, folder: null, thumbnailVersion: 'bench-v1' },
  { id: 'bench-doc-text', name: 'notes.txt', mimeType: 'text/plain', sizeBytes: '1800', createdAt: '2025-01-01T00:00:00.000Z', folderId: null, connectedAccount: { email: 'bench-storage@example.invalid', provider: 's3' }, folder: null, thumbnailVersion: 'bench-v1' },
]
const allFiles = [...media, ...docs]
const nonMediaIds = new Set(docs.map(file => file.id))
const fixtures = new Map()
function initializeFixtures(images) {
  const buckets = images.map(bytes => ({ bytes, digest: hash(bytes) }))
  for (const [index, file] of media.entries()) {
    const { bytes, digest } = buckets[index % buckets.length]
    fixtures.set(file.id, { bytes, grant: { id: file.id, version: file.thumbnailVersion, state: 'ready',
      revision: hash('receipt-' + file.id), digest, bytes: bytes.length, local: true } })
  }
}
function listingGrants(ctx, files) {
  return files.flatMap(file => {
    const grant = fixtures.get(file.id)?.grant
    if (!grant) return []
    ctx.authorized.add(file.id)
    ctx.networkAuthorized.delete(file.id)
    return [grant]
  })
}

const sleep = ms => new Promise(done => setTimeout(done, ms))
const json = (value, status = 200) => ({ status, contentType: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify(value)) })
const noContent = () => ({ status: 204, body: undefined })

function slugCategory(path) {
  if (path === '/gallery') return 'gallery'
  if (path === '/files/batch/thumbnails') return 'authorization'
  if (path === '/files/batch/thumbnail-bytes') return 'thumbnailBytes'
  if (path === '/files/trash') return 'trash'
  if (path === '/files' || path.startsWith('/files/') && !/\/thumbnail$|\/preview$|\/preview-token$/.test(path)) return 'files'
  if (path === '/folders') return 'folders'
  if (path.startsWith('/library/')) return 'library'
  if (path.startsWith('/auth/')) return 'auth'
  if (path === '/connected-accounts' || path.startsWith('/storage/')) return 'layout'
  return 'other'
}

function mockApi(ctx, request, url) {
  const method = request.method()
  const path = url.pathname.replace(/^\/api/, '')
  const query = url.searchParams
  if (path === '/auth/refresh' && method === 'POST') return json({ accessToken })
  if (path === '/auth/me' && method === 'GET') return json({ user: owner })
  if (path === '/auth/logout' && method === 'POST') return noContent()
  if (path === '/connected-accounts' && method === 'GET') return json({ accounts: [] })
  if (path === '/storage/summary' && method === 'GET') return json({ totalBytes: '0', usedBytes: '0', availableBytes: '0', accounts: [] })
  if (path === '/storage/breakdown' && method === 'GET') return json({ photo: '0', video: '0', document: '0' })
  if (path === '/library/stars' && method === 'GET') return json({ fileIds: [] })
  if (path === '/library/stars' && method === 'PATCH') return json({ count: 0 })
  if (path === '/library/albums' && method === 'GET') return json({ albums: [] })
  if (path === '/files/trash' && method === 'GET') return json({ files: [] })
  if (path === '/folders' && method === 'GET') return json({ folders: [] })
  if (path === '/files/shared-links' && method === 'GET') return json({ shares: [] })
  if (path === '/invites' && method === 'GET') return json({ sent: [], received: [] })
  if ((path === '/files' || path === '/gallery') && method === 'GET' && request.headers().authorization !== `Bearer ${accessToken}`) {
    ctx.failures.push(`${ctx.device}: unauthenticated ${path} listing`)
    return json({ message: 'Unauthorized' }, 401)
  }
  if (path === '/files' && method === 'GET') return json({ files: allFiles, total: allFiles.length, page: 1, thumbnailGrants: listingGrants(ctx, allFiles) })
  if (path === '/files/batch/thumbnails' && method === 'POST') {
    const { items } = request.postDataJSON()
    if (!Array.isArray(items) || items.length === 0 || items.length > 40 || request.headers().authorization !== 'Bearer ' + accessToken) {
      ctx.failures.push(`${ctx.device}: invalid authorization batch`)
      return json({ message: 'Invalid authorization batch' }, 400)
    }
    return json({ items: items.map(({ id, version }) => {
      const grant = fixtures.get(id)?.grant
      if (!grant || version !== undefined && version !== grant.version) return { id, state: 'denied' }
      ctx.authorized.add(id)
      ctx.networkAuthorized.add(id)
      return grant
    }) })
  }
  if (/^\/files\/[^/]+\/availability$/.test(path)) return json({ available: true })
  if (/^\/files\/[^/]+\/medium$/.test(path)) return { status: 200, contentType: 'image/webp', body: IMAGE_BYTES }
  if (path.endsWith('/media.json')) return json({ state: 'original' })
  if (path === '/gallery' && method === 'GET') {
    const kind = query.get('kind') ?? 'all'
    const q = (query.get('q') ?? '').toLowerCase()
    let list = media
    if (kind === 'photo') list = list.filter(file => file.mimeType.startsWith('image/'))
    else if (kind === 'video') list = list.filter(file => file.mimeType.startsWith('video/'))
    if (query.get('starred') === '1') list = list.filter(file => file.starred)
    if (q) list = list.filter(file => file.name.toLowerCase().includes(q))
    if (query.get('order') === 'asc') list = [...list].reverse()
    const limit = Math.max(1, Math.min(240, Number(query.get('limit')) || 60))
    const page = Math.max(1, Number(query.get('page')) || 1)
    const start = (page - 1) * limit
    const files = list.slice(start, start + limit)
    return json({ files, total: list.length, page, nextCursor: null, thumbnailGrants: listingGrants(ctx, files) })
  }
  const tokenMatch = path.match(/^\/files\/([^/]+)\/preview-token$/)
  if (tokenMatch && method === 'POST') {
    const id = encodeURIComponent(decodeURIComponent(tokenMatch[1]))
    return json({ path: `/files/${id}/preview`, url: `/api/files/${id}/preview` })
  }
  if (/^\/files\/[^/]+\/preview$/.test(path) && method === 'GET') {
    return { status: 200, contentType: 'image/webp', body: IMAGE_BYTES, preview: true }
  }
  const fileMatch = path.match(/^\/files\/([^/]+)$/)
  if (fileMatch && method === 'GET') {
    const id = decodeURIComponent(fileMatch[1])
    return json({ file: allFiles.find(item => item.id === id) ?? media[0] })
  }
  return { status: 404, contentType: 'application/json; charset=utf-8', body: Buffer.from(JSON.stringify({ message: `Unmocked endpoint: ${method} ${path}` })), unmocked: true }
}

function instrumentation({ sessionId, user }) {
  try {
    if (location.protocol === 'http:' || location.protocol === 'https:') {
      localStorage.setItem('9drive.sessionId', sessionId)
      localStorage.setItem('9drive.user', JSON.stringify(user))
    }
  } catch { /* about:blank */ }

  const createUrl = URL.createObjectURL.bind(URL)
  const revokeUrl = URL.revokeObjectURL.bind(URL)
  const live = new Map()
  const totals = { created: 0, revoked: 0, peakCount: 0, peakBytes: 0 }
  const liveBytes = () => [...live.values()].reduce((sum, bytes) => sum + bytes, 0)
  URL.createObjectURL = blob => {
    const url = createUrl(blob)
    const bytes = typeof blob?.size === 'number' ? blob.size : 0
    live.set(url, bytes)
    totals.created++
    totals.peakCount = Math.max(totals.peakCount, live.size)
    totals.peakBytes = Math.max(totals.peakBytes, liveBytes())
    return url
  }
  URL.revokeObjectURL = url => {
    if (live.delete(url)) totals.revoked++
    return revokeUrl(url)
  }

  let step = { name: 'gallery_initial', startedAt: performance.now() }
  const records = new WeakMap()
  const samples = []
  function ready(node, record) {
    if (record.sampled) return
    record.sampled = true
    samples.push({ step: record.step, ms: performance.now() - record.mountedAt })
  }
  function scan(node) {
    if (!(node instanceof Element)) return
    const found = node.matches?.('.private-thumbnail') ? [node] : [...(node.querySelectorAll?.('.private-thumbnail') ?? [])]
    for (const element of found) {
      if (records.has(element)) continue
      const record = { mountedAt: performance.now(), step: step.name, sampled: false }
      records.set(element, record)
      const image = element.querySelector('img')
      if (element.dataset.ready === 'true' || (image?.complete && image.naturalWidth > 0)) ready(element, record)
      else image?.addEventListener('load', () => ready(element, record), { once: true })
    }
  }
  new MutationObserver(mutations => {
    for (const mutation of mutations) {
      if (mutation.type === 'childList') mutation.addedNodes.forEach(scan)
      else if (mutation.target instanceof Element && mutation.target.matches('.private-thumbnail') && mutation.target.dataset.ready === 'true') {
        let record = records.get(mutation.target)
        if (!record) {
          record = { mountedAt: performance.now(), step: step.name, sampled: false }
          records.set(mutation.target, record)
        }
        ready(mutation.target, record)
      }
    }
  }).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-ready'] })

  window.__bench = {
    beginStep(name) { step = { name, startedAt: performance.now() } },
    elapsed() { return performance.now() - step.startedAt },
    takeSamples(name) { return samples.filter(sample => sample.step === name).map(sample => sample.ms) },
    urlStats() { return { ...totals, activeCount: live.size, activeBytes: liveBytes() } },
  }
}

async function routeContext(context, ctx) {
  await context.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== ctx.origin) {
      ctx.externalRequests.push(url.origin)
      if (request.redirectedFrom() || !['https://www.gravatar.com', 'https://api.dicebear.com'].includes(url.origin)) ctx.externalViolations.add(url.origin)
      await route.abort().catch(() => {})
      return
    }
    if (!url.pathname.startsWith('/api/')) {
      await route.continue().catch(() => {})
      return
    }
    const path = url.pathname.replace(/^\/api/, '')
    if (path === '/files/batch/thumbnail-bytes' && request.method() === 'POST') {
      let items
      try { items = request.postDataJSON()?.items } catch { /* invalid body */ }
      const valid = Array.isArray(items) && items.length > 0 && items.length <= 12 &&
        request.headers().authorization === `Bearer ${accessToken}` && items.every(item => {
          const grant = fixtures.get(item?.id)?.grant
          return grant && ctx.authorized.has(item.id) && item.version === grant.version && item.revision === grant.revision
        })
      if (!valid) {
        ctx.failures.push(`${ctx.device}: invalid or unauthorized local thumbnail batch`)
        await route.fulfill({ status: 400, contentType: 'application/json', body: '{}' }).catch(() => {})
        return
      }
      const header = Buffer.alloc(items.length * 4)
      const bodies = items.map((item, index) => {
        const bytes = fixtures.get(item.id).bytes
        header.writeUInt32BE(bytes.length, index * 4)
        return bytes
      })
      const body = Buffer.concat([header, ...bodies])
      const step = ctx.currentStepName
      const batch = { step, category: 'thumbnailBytes', fileId: null, fulfilled: false, aborted: false, bytes: 0, itemCount: items.length }
      const logical = items.map(item => ({ step, category: 'thumbnail', fileId: item.id, versioned: true,
        fulfilled: false, aborted: false, bytes: 0, logical: true, transport: 'batch', listingAuthorized: !ctx.networkAuthorized.has(item.id) }))
      ctx.requests.push(batch, ...logical)
      ctx.inFlightThumbs++
      try {
        if (config.thumbLatencyMs) await sleep(config.thumbLatencyMs)
        await route.fulfill({ status: 200, contentType: 'application/octet-stream',
          headers: { 'Cache-Control': 'private, no-store', 'Content-Length': String(body.length) }, body })
        batch.fulfilled = true; batch.bytes = body.length
        for (const [index, record] of logical.entries()) { record.fulfilled = true; record.bytes = bodies[index].length }
      } catch {
        batch.aborted = true
        for (const record of logical) record.aborted = true
      } finally { ctx.inFlightThumbs-- }
      return
    }
    const thumbMatch = path.match(/^\/files\/([^/]+)\/thumbnail$/)
    if (thumbMatch) {
      const record = {
        step: ctx.currentStepName, category: 'thumbnail', fileId: decodeURIComponent(thumbMatch[1]),
        versioned: url.searchParams.has('v'), fulfilled: false, aborted: false, bytes: 0, transport: 'individual',
      }
      ctx.requests.push(record)
      ctx.failures.push(`${ctx.device}: unexpected individual thumbnail delivery for ${record.fileId}`)
      const bytes = fixtures.get(record.fileId)?.bytes ?? IMAGE_BYTES
      ctx.inFlightThumbs++
      try {
        if (config.thumbLatencyMs) await sleep(config.thumbLatencyMs)
        await route.fulfill({
          status: 200, contentType: 'image/webp',
          headers: { 'Access-Control-Allow-Origin': ctx.origin, 'Cache-Control': 'private, no-store', 'Content-Length': String(bytes.length) },
          body: bytes,
        })
        record.fulfilled = true
        record.bytes = bytes.length
      } catch {
        record.aborted = true
      } finally {
        ctx.inFlightThumbs--
      }
      return
    }
    if (path === '/gallery' && request.method() === 'GET') await sleep(GALLERY_API_LATENCY_MS)
    const mock = mockApi(ctx, request, url)
    const record = {
      step: ctx.currentStepName, category: slugCategory(path), fileId: null,
      versioned: false, fulfilled: false, aborted: false, bytes: 0, unmocked: Boolean(mock.unmocked),
    }
    if (mock.unmocked) ctx.unmockedEndpoints.add(`${request.method()} ${path}`)
    ctx.requests.push(record)
    try {
      const response = {
        status: mock.status,
        headers: { 'Cache-Control': 'private, no-store', ...(mock.body ? { 'Content-Length': String(mock.body.length) } : {}) },
      }
      if (mock.contentType) response.contentType = mock.contentType
      if (mock.body !== undefined) response.body = mock.body
      await route.fulfill(response)
      record.fulfilled = true
      record.bytes = mock.body?.length ?? 0
      if (path === '/gallery' && request.method() === 'GET' && mock.status === 200) ctx.galleryPages++
    } catch {
      record.aborted = true
    }
  })
}

function percentiles(values) {
  if (!values.length) return { n: 0, min: null, p50: null, p95: null, max: null, mean: null }
  const sorted = [...values].sort((a, b) => a - b)
  const pick = p => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))]
  const round = value => Math.round(value * 100) / 100
  return {
    n: sorted.length, min: round(sorted[0]), p50: round(pick(0.5)), p95: round(pick(0.95)),
    max: round(sorted.at(-1)), mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
  }
}

const round = (value, digits = 2) => value === null || value === undefined || !Number.isFinite(value)
  ? null
  : Math.round(value * 10 ** digits) / 10 ** digits

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function waitIdle(ctx) {
  await waitFor(() => ctx.inFlightThumbs === 0, 5000, 'thumbnail requests')
}

async function waitVisible(page, scope, timeoutMs = TIMEOUT_MS) {
  return page.evaluate(({ scope, timeout }) => new Promise(done => {
    const deadline = performance.now() + timeout
    let firstRowMs
    const check = () => {
      const root = document.querySelector(scope)
      if (!root) {
        if (performance.now() > deadline) return done({ ok: false, ms: window.__bench.elapsed(), visible: 0, ready: 0, total: 0, reason: 'scope-missing' })
        return requestAnimationFrame(check)
      }
      const all = [...root.querySelectorAll('.private-thumbnail')]
      const isVisible = element => {
        const rect = element.getBoundingClientRect()
        if (!(rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth)) return false
        let left = Math.max(rect.left, 0)
        let right = Math.min(rect.right, innerWidth)
        let top = Math.max(rect.top, 0)
        let bottom = Math.min(rect.bottom, innerHeight)
        for (let node = element.parentElement; node; node = node.parentElement) {
          const style = getComputedStyle(node)
          if (style.overflowX === 'visible' && style.overflowY === 'visible') continue
          const clip = node.getBoundingClientRect()
          if (style.overflowX !== 'visible') { left = Math.max(left, clip.left); right = Math.min(right, clip.right) }
          if (style.overflowY !== 'visible') { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom) }
        }
        return right - left > 0 && bottom - top > 0
      }
      const visible = all.filter(isVisible)
      const missing = scope === '.gallery' ? [...root.querySelectorAll('.gallery-item[data-gallery-item]')].filter(item => isVisible(item) && !item.querySelector('.private-thumbnail')).length : 0
      const ready = visible.filter(element => {
        const image = element.querySelector('img')
        return element.dataset.ready === 'true' || Boolean(image?.complete && image.naturalWidth > 0)
      })
      if (visible.length && firstRowMs === undefined) {
        const top = visible[0].getBoundingClientRect().top
        if (visible.filter(tile => Math.abs(tile.getBoundingClientRect().top - top) < 4).every(tile => ready.includes(tile))) {
          firstRowMs = Math.round(window.__bench.elapsed())
        }
      }
      if (visible.length > 0 && ready.length === visible.length && missing === 0) {
        return done({ ok: true, firstRowMs, ms: window.__bench.elapsed(), visible: visible.length, ready: ready.length, missing, total: all.length })
      }
      if (performance.now() > deadline) {
        return done({ ok: false, ms: window.__bench.elapsed(), visible: visible.length, ready: ready.length, missing, total: all.length, reason: missing ? 'missing-tiles' : 'not-ready' })
      }
      requestAnimationFrame(check)
    }
    check()
  }), { scope, timeout: timeoutMs })
}

async function snapshot(ctx, page, step, readyCheck) {
  await waitIdle(ctx)
  await page.waitForTimeout(SETTLE_MS)
  await waitIdle(ctx)
  const requests = ctx.requests.slice(step.requestIndex)
  const thumbs = requests.filter(request => request.category === 'thumbnail')
  const samples = await page.evaluate(name => window.__bench.takeSamples(name), step.name)
  const urlStats = await page.evaluate(() => window.__bench.urlStats())
  const uniqueIds = new Set(thumbs.map(request => request.fileId))
  const delivered = thumbs.filter(request => request.fulfilled)
  const repeatDeliveries = delivered.filter(request => step.seenBefore.has(request.fileId)).length
  const duplicateDeliveries = delivered.length - new Set(delivered.map(request => request.fileId)).size
  const batches = requests.filter(request => request.category === 'thumbnailBytes')
  const repeatRequests = thumbs.filter(request => step.seenBefore.has(request.fileId)).length
  const categories = {}
  for (const request of requests.filter(request => !request.logical)) categories[request.category] = (categories[request.category] ?? 0) + 1
  return {
    name: step.name,
    visibleReadyMs: readyCheck ? round(readyCheck.ms) : null,
    readyCheck,
    elapsedMs: round(performance.now() - step.nodeStart),
    thumbnailRequests: {
      initiated: thumbs.length,
      fulfilled: thumbs.filter(request => request.fulfilled).length,
      aborted: thumbs.filter(request => request.aborted).length,
      bytes: thumbs.reduce((sum, request) => sum + (request.fulfilled ? request.bytes : 0), 0),
      uniqueFileIds: uniqueIds.size,
      repeatRequests,
      newRequests: thumbs.length - repeatRequests,
      withinStepDuplicates: thumbs.length - uniqueIds.size,
      repeatDeliveries, duplicateDeliveries, listingGrantDeliveries: delivered.filter(request => request.listingAuthorized).length,
      batchRequests: batches.length, batchBytes: batches.reduce((sum, request) => sum + (request.fulfilled ? request.bytes : 0), 0),
      individualRequests: thumbs.filter(request => request.transport === 'individual').length,
      versionedRequests: thumbs.filter(request => request.versioned).length,
      unversionedRequests: thumbs.filter(request => !request.versioned).length,
      nonMediaRequests: thumbs.filter(request => nonMediaIds.has(request.fileId)).length,
    },
    apiRequests: {
      total: requests.filter(request => !request.logical).length,
      byCategory: categories,
      galleryPages: ctx.galleryPages - step.galleryPagesBefore,
    },
    tileReadyMs: percentiles(samples),
    urlMemory: {
      createdDelta: urlStats.created - step.urlBefore.created,
      revokedDelta: urlStats.revoked - step.urlBefore.revoked,
      activeCount: urlStats.activeCount,
      activeBytes: urlStats.activeBytes,
      peakCount: urlStats.peakCount,
      peakBytes: urlStats.peakBytes,
    },
    _samples: samples,
  }
}

async function beginStep(ctx, page, name) {
  ctx.currentStepName = name
  const urlBefore = await page.evaluate(() => window.__bench.urlStats())
  await page.evaluate(stepName => window.__bench.beginStep(stepName), name)
  return {
    name, nodeStart: performance.now(), requestIndex: ctx.requests.length,
    galleryPagesBefore: ctx.galleryPages,
    seenBefore: new Set(ctx.requests.filter(request => request.category === 'thumbnail' && request.fulfilled).map(request => request.fileId)),
    urlBefore,
  }
}

async function runStep(ctx, page, name, { action, scope, ready, timeout = TIMEOUT_MS }) {
  const step = await beginStep(ctx, page, name)
  await action()
  let readyCheck = null
  if (ready) readyCheck = await ready()
  else if (scope) readyCheck = await waitVisible(page, scope, timeout)
  if (readyCheck && !readyCheck.ok) {
    ctx.failures.push(`${ctx.device}: ${name} readiness failed (${readyCheck.reason ?? 'timeout'}): ${readyCheck.ready}/${readyCheck.visible}`)
  }
  const result = await snapshot(ctx, page, step, readyCheck)
  ctx.steps.push(result)
  return result
}

async function checkFileWindow(page, device) {
  const grid = page.locator('.folio-files:not(.skeleton *)')
  const first = grid.locator('[aria-posinset="1"]')
  const settle = () => page.evaluate(() => new Promise(done => {
    requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))
  }))
  await page.evaluate(() => window.scrollTo(0, 0))
  await first.waitFor()
  const count = Number(await first.getAttribute('aria-setsize'))
  if (count !== config.items + 2) throw new Error(`Unexpected file count ${count}`)
  await first.locator('.folio-select').evaluate(node => node.click())
  for (const mode of ['grid', 'list']) {
    if (mode === 'list') {
      await page.getByLabel('Show files as list', { exact: true }).click()
      await page.locator('.folio-files.folio-list').waitFor()
    }
    if (mode === 'grid' && device.name === 'desktop') {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 2))
      await settle()
      const anchor = await grid.evaluate(root => [...root.children].find(item => item.getBoundingClientRect().bottom > 0)?.getAttribute('aria-posinset'))
      if (!anchor) throw new Error('Empty window after jump')
      await page.setViewportSize({ width: 690, height: 770 })
      await page.waitForFunction(id => {
        const rect = document.querySelector(`.folio-files [aria-posinset="${id}"]`)?.getBoundingClientRect()
        return rect && rect.bottom > 0 && rect.top < window.innerHeight && rect.width > 0
      }, anchor)
      await settle()
      await page.setViewportSize(device.viewport)
      await settle()
      await page.evaluate(() => window.scrollTo(0, 0))
      await first.waitFor()
    }
    await first.locator('.folio-open').focus()
    await settle()
    const dimensions = await grid.evaluate(root => {
      const items = root.querySelectorAll('.folio-item')
      const columns = root.classList.contains('folio-list') ? 1 : Number(getComputedStyle(root).getPropertyValue('--columns'))
      const first = items[0].getBoundingClientRect()
      const last = items[columns - 1].getBoundingClientRect()
      const next = items[columns].getBoundingClientRect()
      if (first.width <= 0 || first.height <= 0 || Math.abs(last.right - root.getBoundingClientRect().right) > 1 ||
          last.top !== first.top || next.top < first.bottom - 1) throw new Error('Incorrect virtual file layout')
      return { columns, mounted: items.length }
    })
    if (dimensions.mounted > 100) throw new Error('Unbounded initial file window')
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    await grid.locator(`[aria-posinset="${count}"]`).waitFor({ state: 'visible' })
    await settle()
    const mounted = await grid.evaluate(root => {
      const items = root.querySelectorAll('.folio-item')
      const last = items[items.length - 1].getBoundingClientRect()
      if (last.bottom > innerHeight + 1 || last.top < 0) throw new Error(`Last file outside viewport: ${last.bottom}, root ${root.getBoundingClientRect().bottom}, scroll ${scrollY}/${document.documentElement.scrollHeight}, first/last height ${items[0].getBoundingClientRect().height}/${last.height}`)
      if (!items[0].contains(document.activeElement)) throw new Error('Lost focus on scroll')
      return items.length
    })
    if (mounted > 100) throw new Error('Unbounded end of file window')
    await first.locator('.folio-open').evaluate(node => node.blur())
    await first.waitFor({ state: 'detached' })
    await page.evaluate(() => window.scrollTo(0, 0))
    await first.waitFor()
    if (!await first.locator('.folio-select').isChecked()) throw new Error('Lost file selection')
    console.error(`${device.name} ${mode}: ${count} files, ${dimensions.columns} columns, mounted ${dimensions.mounted} / ${mounted} at start / end`)
  }
}

async function runDevice(browser, device, origin) {
  const context = await browser.newContext({
    viewport: device.viewport, deviceScaleFactor: device.deviceScaleFactor,
    isMobile: device.isMobile, hasTouch: device.hasTouch,
    serviceWorkers: 'block', locale: 'en-US', colorScheme: 'light', reducedMotion: 'reduce',
  })
  await context.addInitScript(instrumentation, { sessionId, user: owner })
  const ctx = {
    device: device.name, origin, currentStepName: 'gallery_initial',
    inFlightThumbs: 0, galleryPages: 0, requests: [], steps: [], authorized: new Set(), networkAuthorized: new Set(),
    leaveCheckpoints: [], failures: [], externalRequests: [], externalViolations: new Set(), redirects: 0, unmockedEndpoints: new Set(),
  }
  await routeContext(context, ctx)
  const page = await context.newPage()
  page.setDefaultTimeout(TIMEOUT_MS)
  const pageErrors = []
  page.on('response', response => { if ([301, 302, 303, 307, 308].includes(response.status())) ctx.redirects++ })
  page.on('pageerror', error => pageErrors.push(String(error?.message ?? error).slice(0, 300)))
  const consoleErrors = []
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 300)) })

  try {
    const start = performance.now()
    const initialStep = {
      name: 'gallery_initial', nodeStart: start, requestIndex: 0, galleryPagesBefore: 0,
      seenBefore: new Set(), urlBefore: { created: 0, revoked: 0, activeCount: 0, activeBytes: 0, peakCount: 0, peakBytes: 0 },
    }
    ctx.currentStepName = 'gallery_initial'
    await page.goto(`${origin}/gallery`, { waitUntil: 'domcontentloaded' })
    const initialReady = await waitVisible(page, '.gallery')
    if (!initialReady.ok) ctx.failures.push(`${device.name}: gallery_initial readiness failed (${initialReady.reason ?? 'timeout'})`)
    const initial = await snapshot(ctx, page, initialStep, initialReady)
    initial.elapsedMs = round(performance.now() - start)
    ctx.steps.push(initial)

    for (let index = 1; index <= config.remounts; index++) {
      ctx.currentStepName = 'leave_gallery'
      await page.evaluate(() => document.querySelector('a[href="/trash"]').click())
      await page.waitForFunction(() => document.querySelector('h1')?.textContent?.trim() === 'Trash')
      await page.waitForTimeout(80)
      const afterLeave = await page.evaluate(() => window.__bench.urlStats())
      ctx.leaveCheckpoints.push({ name: `leave_gallery_${index}`, activeCount: afterLeave.activeCount, activeBytes: afterLeave.activeBytes })
      await runStep(ctx, page, `remount_${index}`, {
        action: () => page.evaluate(() => document.querySelector('a[href="/gallery"]').click()),
        scope: '.gallery',
      })
    }

    await page.evaluate(() => window.scrollTo(0, 0))
    const settleScroll = () => page.evaluate(() => new Promise(done => {
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))
    }))
    await runStep(ctx, page, 'scroll_away', {
      action: async () => {
        await page.evaluate(distance => {
          window.scrollTo(0, Math.min(distance, Math.max(0, document.documentElement.scrollHeight - innerHeight - 40)))
        }, SCROLL_AWAY_PX)
        await settleScroll()
      },
      scope: '.gallery',
    })
    await runStep(ctx, page, 'scroll_back', {
      action: async () => {
        await page.evaluate(() => window.scrollTo(0, 0))
        await settleScroll()
      },
      scope: '.gallery',
    })

    const refresh = await runStep(ctx, page, 'hard_refresh', {
      action: () => page.reload({ waitUntil: 'domcontentloaded' }),
      scope: '.gallery',
    })
    if (refresh.thumbnailRequests.fulfilled || !refresh.apiRequests.galleryPages) {
      ctx.failures.push(device.name + ': hard refresh must use listing authorization and cached images without transfers')
    }
    await runStep(ctx, page, 'preview_open', {
      action: () => page.evaluate(() => document.querySelector('.gallery-item .gallery-open').click()),
      ready: async () => {
        await page.waitForFunction(() => Boolean(document.querySelector('dialog.media-viewer[open] .media-stage[data-ready="true"]')))
        return waitVisible(page, '.media-viewer')
      },
    })
    await runStep(ctx, page, 'preview_close', {
      action: async () => {
        await page.keyboard.press('Escape')
        await page.waitForFunction(() => !document.querySelector('dialog.media-viewer[open]'))
      },
    })

    for (let index = 1; index <= config.loadMorePages; index++) {
      const expectedPages = ctx.galleryPages + 1
      await runStep(ctx, page, `load_more_${index}`, {
        action: () => page.getByRole('navigation', { name: 'Gallery pages' }).getByRole('button', { name: 'Next' }).evaluate(node => node.click()),
        ready: async () => {
          await waitFor(() => ctx.galleryPages >= expectedPages, TIMEOUT_MS, `gallery page ${expectedPages}`)
          await page.getByText(new RegExp('Page ' + (index + 1) + ' of')).waitFor()
          await page.evaluate(() => window.scrollTo(0, 0))
          await settleScroll()
          return waitVisible(page, '.gallery')
        },
      })
    }

    if (device.includeFiles || config.checkFiles) {
      await runStep(ctx, page, 'files_open', {
        action: () => page.evaluate(() => document.querySelector('a[href="/all-files"]').click()),
        scope: '.folio-files',
        timeout: 30000,
      })
    }

    if (config.checkFiles) await checkFileWindow(page, device)
    const finalUrlStats = await page.evaluate(() => window.__bench.urlStats())
    // Measure cleanup in the same document. A navigation/reload would hide
    // leaked object URLs by destroying the browser's URL registry for us.
    await page.locator('button.folio-avatar').evaluate(button => button.click())
    await page.getByRole('button', { name: 'Log out', exact: true }).evaluate(button => button.click())
    await page.waitForURL('**/login')
    await waitIdle(ctx)
    const afterLogout = await page.evaluate(() => window.__bench.urlStats())
    if (afterLogout.activeCount || afterLogout.created !== afterLogout.revoked) {
      ctx.failures.push(`${device.name}: ${afterLogout.activeCount} object URLs retained after logout`)
    }
    if (!initial.apiRequests.galleryPages || !initial.thumbnailRequests.listingGrantDeliveries || !initial.thumbnailRequests.batchRequests) {
      ctx.failures.push(`${device.name}: cold Gallery did not deliver listed thumbnails through binary batches`)
    }
    for (const origin of ctx.externalViolations) ctx.failures.push(`${device.name}: unexpected external or redirect request to ${origin}`)
    if (ctx.redirects) ctx.failures.push(`${device.name}: observed ${ctx.redirects} redirect response(s)`)
    for (const endpoint of ctx.unmockedEndpoints) ctx.failures.push(`${device.name}: unmocked API endpoint ${endpoint}`)
    for (const error of pageErrors) ctx.failures.push(`${device.name}: page error: ${error}`)
    for (const step of ctx.steps) {
      if (/^(remount_\d+|scroll_back|hard_refresh)$/.test(step.name) && step.thumbnailRequests.repeatDeliveries) {
        ctx.failures.push(`${device.name}: ${step.name} delivered ${step.thumbnailRequests.repeatDeliveries} already-warmed thumbnail(s)`)
      }
      if (step.thumbnailRequests.duplicateDeliveries) ctx.failures.push(`${device.name}: ${step.name} delivered ${step.thumbnailRequests.duplicateDeliveries} duplicate thumbnail(s)`)
      if (step.thumbnailRequests.nonMediaRequests > 0) {
        ctx.failures.push(`${device.name}: ${step.name} requested thumbnails for ${step.thumbnailRequests.nonMediaRequests} non-media file(s)`)
      }
    }
    const summary = summarize(ctx, finalUrlStats)
    return {
      device: device.name,
      viewport: device.viewport,
      deviceScaleFactor: device.deviceScaleFactor,
      isMobile: device.isMobile,
      hasTouch: device.hasTouch,
      steps: ctx.steps.map(({ _samples, ...step }) => step),
      checkpoints: ctx.leaveCheckpoints,
      afterLogout,
      summary,
      failures: ctx.failures,
      blockedExternalRequests: [...new Set(ctx.externalRequests)],
      pageErrors,
      consoleErrorCount: consoleErrors.length,
    }
  } finally {
    await context.close().catch(() => {})
  }
}

function aggregateThumbs(steps) {
  const sum = key => steps.reduce((total, step) => total + step.thumbnailRequests[key], 0)
  return {
    initiated: sum('initiated'), fulfilled: sum('fulfilled'), aborted: sum('aborted'),
    bytes: sum('bytes'), batchRequests: sum('batchRequests'), batchBytes: sum('batchBytes'),
    individualRequests: sum('individualRequests'), repeatDeliveries: sum('repeatDeliveries'), duplicateDeliveries: sum('duplicateDeliveries'),
    listingGrantDeliveries: sum('listingGrantDeliveries'),
    repeatRequests: sum('repeatRequests'), newRequests: sum('newRequests'),
    versionedRequests: sum('versionedRequests'), unversionedRequests: sum('unversionedRequests'),
    nonMediaRequests: sum('nonMediaRequests'),
  }
}

function summarize(ctx, finalUrlStats) {
  const steps = ctx.steps
  const find = name => steps.find(step => step.name === name)
  const remounts = steps.filter(step => /^remount_\d+$/.test(step.name))
  const deep = steps.filter(step => /^load_more_\d+$/.test(step.name))
  const nonFilesSteps = steps.filter(step => step.name !== 'files_open')
  const allSamples = nonFilesSteps.flatMap(step => step._samples)
  const totalThumbs = aggregateThumbs(steps)
  const leaves = ctx.leaveCheckpoints
  const initial = find('gallery_initial')
  const scrollAway = find('scroll_away')
  const scrollBack = find('scroll_back')
  const previewOpen = find('preview_open')
  const previewClose = find('preview_close')
  const filesOpen = find('files_open')
  const versioned = totalThumbs.versionedRequests
  const unversioned = totalThumbs.unversionedRequests
  return {
    tileReadyMs: percentiles(allSamples),
    visibleReadyMs: percentiles(nonFilesSteps.filter(step => step.visibleReadyMs !== null).map(step => step.visibleReadyMs)),
    galleryInitial: initial ? {
      visibleReadyMs: initial.visibleReadyMs, elapsedMs: initial.elapsedMs,
      tileReadyMs: initial.tileReadyMs, thumbnailRequests: initial.thumbnailRequests,
    } : null,
    remount: {
      count: remounts.length,
      visibleReadyMs: percentiles(remounts.filter(step => step.visibleReadyMs !== null).map(step => step.visibleReadyMs)),
      tileReadyMs: percentiles(remounts.flatMap(step => step._samples)),
      totalRequests: remounts.reduce((total, step) => total + step.thumbnailRequests.initiated, 0),
      repeatRequests: remounts.reduce((total, step) => total + step.thumbnailRequests.repeatRequests, 0),
      newRequests: remounts.reduce((total, step) => total + step.thumbnailRequests.newRequests, 0),
      zeroNetworkSteps: remounts.filter(step => step.thumbnailRequests.initiated === 0).length,
    },
    scrollAwayBack: {
      away: scrollAway ? { visibleReadyMs: scrollAway.visibleReadyMs, tileReadyMs: scrollAway.tileReadyMs, initiated: scrollAway.thumbnailRequests.initiated, newRequests: scrollAway.thumbnailRequests.newRequests } : null,
      back: scrollBack ? { visibleReadyMs: scrollBack.visibleReadyMs, tileReadyMs: scrollBack.tileReadyMs, initiated: scrollBack.thumbnailRequests.initiated, repeatRequests: scrollBack.thumbnailRequests.repeatRequests, newRequests: scrollBack.thumbnailRequests.newRequests } : null,
    },
    previewStrip: previewOpen ? {
      visibleReadyMs: previewOpen.visibleReadyMs, tileReadyMs: previewOpen.tileReadyMs,
      initiated: previewOpen.thumbnailRequests.initiated,
      repeatRequests: previewOpen.thumbnailRequests.repeatRequests,
      newRequests: previewOpen.thumbnailRequests.newRequests,
      activeAfterClose: previewClose?.urlMemory.activeCount ?? null,
    } : null,
    filesView: filesOpen ? {
      visibleReadyMs: filesOpen.visibleReadyMs, tileReadyMs: filesOpen.tileReadyMs,
      initiated: filesOpen.thumbnailRequests.initiated,
      repeatRequests: filesOpen.thumbnailRequests.repeatRequests,
      newRequests: filesOpen.thumbnailRequests.newRequests,
    } : null,
    pagination: {
      pages: deep.length,
      galleryPages: deep.reduce((total, step) => total + step.apiRequests.galleryPages, 0),
      visibleReadyMs: percentiles(deep.filter(step => step.visibleReadyMs !== null).map(step => step.visibleReadyMs)),
      tileReadyMs: percentiles(deep.flatMap(step => step._samples)),
      thumbnailRequests: aggregateThumbs(deep),
    },
    thumbnailNetwork: {
      ...totalThumbs,
      distinctFileIds: new Set(ctx.requests.filter(request => request.category === 'thumbnail').map(request => request.fileId)).size,
      repeatRate: totalThumbs.initiated ? round(totalThumbs.repeatRequests / totalThumbs.initiated, 4) : null,
    },
    urlMemory: {
      created: finalUrlStats.created, revoked: finalUrlStats.revoked,
      activeCount: finalUrlStats.activeCount, activeBytes: finalUrlStats.activeBytes,
      peakCount: finalUrlStats.peakCount, peakBytes: finalUrlStats.peakBytes,
      activeAfterLeaves: leaves.map(checkpoint => checkpoint.activeCount),
      maxActiveAfterLeave: leaves.length ? Math.max(...leaves.map(checkpoint => checkpoint.activeCount)) : null,
      leakGrowthAcrossLeaves: leaves.length > 1 ? leaves.at(-1).activeCount - leaves[0].activeCount : null,
    },
    cacheEligibility: {
      mockCacheControl: 'private, no-store',
      thumbnailPathsVersioned: totalThumbs.initiated === 0 ? 'none' : unversioned === 0 ? true : versioned === 0 ? false : 'mixed',
      versionedRequests: versioned,
      unversionedRequests: unversioned,
      nonMediaThumbnailRequests: totalThumbs.nonMediaRequests,
      nonMediaEligibilityOk: totalThumbs.nonMediaRequests === 0,
      remountRepeatRequests: remounts.reduce((total, step) => total + step.thumbnailRequests.repeatRequests, 0),
      scrollBackRepeatRequests: scrollBack?.thumbnailRequests.repeatRequests ?? null,
      previewStripRepeatRequests: previewOpen?.thumbnailRequests.repeatRequests ?? null,
      filesRepeatRequests: filesOpen?.thumbnailRequests.repeatRequests ?? null,
    },
  }
}

function printSummary(report) {
  const lines = [
    'Thumbnail browser benchmark',
    `build=${report.build.distDir} files=${report.build.files} jsBytes=${report.build.jsBytes} items=${report.config.items}`,
  ]
  for (const [name, device] of Object.entries(report.devices)) {
    const s = device.summary
    const pct = value => value?.n ? `${value.p50}/${value.p95}ms (n=${value.n})` : 'n/a'
    lines.push(`[${name}] viewport=${device.viewport.width}x${device.viewport.height} dpr=${device.deviceScaleFactor}`)
    lines.push(`  initial ready=${s.galleryInitial?.visibleReadyMs}ms tile p50/p95=${pct(s.galleryInitial?.tileReadyMs)} requests=${s.galleryInitial?.thumbnailRequests.initiated ?? 0}`)
    lines.push(`  remounts=${s.remount.count} requests=${s.remount.totalRequests} repeat=${s.remount.repeatRequests} new=${s.remount.newRequests} zeroNetwork=${s.remount.zeroNetworkSteps} ready p50/p95=${pct(s.remount.visibleReadyMs)} tile p50/p95=${pct(s.remount.tileReadyMs)}`)
    lines.push(`  scroll away/back init=${s.scrollAwayBack.away?.initiated ?? 0}/${s.scrollAwayBack.back?.initiated ?? 0} backRepeat=${s.scrollAwayBack.back?.repeatRequests ?? 0} backReady=${s.scrollAwayBack.back?.visibleReadyMs}ms`)
    lines.push(`  preview strip init=${s.previewStrip?.initiated ?? 0} repeat=${s.previewStrip?.repeatRequests ?? 0}`)
    if (s.filesView) lines.push(`  files view init=${s.filesView.initiated} repeat=${s.filesView.repeatRequests} ready=${s.filesView.visibleReadyMs}ms`)
    lines.push(`  load more pages=${s.pagination.pages} feedPages=${s.pagination.galleryPages} init=${s.pagination.thumbnailRequests.initiated} tile p50/p95=${pct(s.pagination.tileReadyMs)}`)
    lines.push(`  network thumb init=${s.thumbnailNetwork.initiated} repeat=${s.thumbnailNetwork.repeatRequests} bytes=${s.thumbnailNetwork.bytes} batches=${s.thumbnailNetwork.batchRequests} wireBytes=${s.thumbnailNetwork.batchBytes} listingGrants=${s.thumbnailNetwork.listingGrantDeliveries} versioned=${s.thumbnailNetwork.versionedRequests}/${s.thumbnailNetwork.initiated}`)
    lines.push(`  urlMemory active=${s.urlMemory.activeCount} bytes=${s.urlMemory.activeBytes} peakCount=${s.urlMemory.peakCount} created=${s.urlMemory.created} revoked=${s.urlMemory.revoked} maxAfterLeave=${s.urlMemory.maxActiveAfterLeave}`)
    lines.push(`  cache versioned=${s.cacheEligibility.thumbnailPathsVersioned} nonMediaReq=${s.cacheEligibility.nonMediaThumbnailRequests} remountRepeat=${s.cacheEligibility.remountRepeatRequests} scrollBackRepeat=${s.cacheEligibility.scrollBackRepeatRequests}`)
    if (device.blockedExternalRequests?.length) lines.push(`  blockedExternal=${device.blockedExternalRequests.join(', ')}`)
  }
  lines.push(`failures=${report.failures.length}`)
  for (const failure of report.failures.slice(0, 20)) lines.push(`  ! ${failure}`)
  console.log(lines.join('\n'))
}

async function main() {
  const playwright = loadPlaywright(args.playwright)
  const chromePath = findChrome(args.chrome)
  const server = await serveStatic(config.distDir)
  const browser = await playwright.chromium.launch({
    headless: true,
    executablePath: chromePath,
    args: ['--renderer-process-limit=1', '--num-raster-threads=1', '--disable-gpu', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1', '--no-sandbox', '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--disable-renderer-backgrounding'],
  })
  const devices = [{
    name: 'desktop', viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1,
    isMobile: false, hasTouch: false, includeFiles: true,
  }]
  if (!config.skipMobile) {
    devices.push({
      name: 'mobile', viewport: { width: 390, height: 844 }, deviceScaleFactor: 2,
      isMobile: true, hasTouch: true, includeFiles: false,
    })
  }
  let report
  try {
    const images = await fixtureImages(browser)
    initializeFixtures(images)
    report = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      config: {
        items: config.items, remounts: config.remounts, loadMorePages: config.loadMorePages,
        thumbLatencyMs: config.thumbLatencyMs, galleryApiLatencyMs: GALLERY_API_LATENCY_MS,
        settleMs: SETTLE_MS, scrollAwayPx: SCROLL_AWAY_PX,
        mockCacheControl: 'private, no-store', mockImageBytes: images[0].length,
        mockAuth: 'JWT-shaped future-exp access token, refresh token and stored user; no real credentials',
      },
      build: { distDir: config.distDir, ...distStats(config.distDir) },
      environment: {
        bun: Bun.version,
        platform: `${platform()} ${release()} ${arch()}`,
        cpuCount: cpus().length,
        totalMemoryBytes: totalmem(),
        browserVersion: browser.version(),
        chromeExecutable: chromePath ?? 'playwright-bundled',
      },
      devices: {},
      failures: [],
    }
    if (args['check-storage']) {
      const { checkStorage } = await import('./thumbnail-storage.mjs')
      await checkStorage(browser, IMAGE_BYTES)
    }
    for (const device of devices) {
      process.stderr.write(`[thumbnail-bench] ${device.name} ${device.viewport.width}x${device.viewport.height}...\n`)
      const result = await runDevice(browser, device, server.origin)
      report.devices[device.name] = result
      report.failures.push(...result.failures)
    }
  } finally {
    await browser.close().catch(() => {})
    await server.close()
  }
  if (args.out) writeFileSync(args.out, JSON.stringify(report, null, 2))
  console.log(args.json ? JSON.stringify(report, null, 2) : '')
  if (!args.json) printSummary(report)
  if (report.failures.length) process.exitCode = 1
}

main().catch(error => {
  console.error(`[thumbnail-bench] ${error?.stack ?? error}`)
  process.exit(1)
})
