import assert from 'node:assert/strict'
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'bun:test'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { fetchStorageRedirect } from './direct-storage.mjs'
import mysql from 'mysql2/promise'
import { chromium } from 'playwright-core'

// Hard-coded service names/credentials prevent this suite from targeting a real
// deployment. It must run only inside the disposable media-run.sh network.
const origin = 'http://frontend'
const api = `${origin}/api`
const password = randomUUID()
const ownerEmail = `${randomUUID()}@example.invalid`
const fixtureSecret = 'disposable-fixture-only-no-real-data-allowed'
const state = {}
const waitMs = 180_000

async function json(path, token, method = 'GET', body, status = 200) {
  const response = await fetch(`${api}${path}`, {
    method,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(body !== undefined && { 'Content-Type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  // Do not include paths here: some contain bearer capabilities.
  assert.equal(response.status, status, `${method} API returned HTTP ${response.status}, expected ${status}`)
  return status === 204 ? null : response.json()
}

function apiUrl(path) {
  const url = new URL(path, origin)
  assert.equal(url.origin, origin, 'fixture URL must remain on the test frontend')
  if (!url.pathname.startsWith('/api/')) url.pathname = '/api' + url.pathname
  return url.href
}

async function previewUrl(fileId) {
  const result = await json(`/files/${fileId}/preview-token`, state.owner, 'POST', undefined, 201)
  assert.equal(typeof result.path, 'string', 'private preview must return a path')
  return apiUrl(result.path)
}

async function share(fileId) {
  const result = await json(`/files/${fileId}/share`, state.owner, 'POST', undefined, 201)
  const page = new URL(result.url)
  assert.equal(page.origin, origin)
  assert.match(page.pathname, /^\/public\/files\/[^/]+$/)
  return { id: result.shareId, page: page.href, preview: apiUrl(page.pathname + '/preview') }
}

function relativeResource(preview, value, label) {
  assert.equal(typeof value, 'string', `${label} must be a relative path`)
  assert.ok(value && !value.startsWith('/') && !value.startsWith('//') && !/^[a-z][a-z\d+.-]*:/i.test(value), `${label} must be relative`)
  const base = new URL(preview + '/')
  const url = new URL(value, base)
  assert.equal(url.origin, base.origin, `${label} must be same-origin`)
  assert.ok(url.pathname.startsWith(base.pathname), `${label} must stay in its preview scope`)
  return url.href
}

function childResource(preview, parent, value, label) {
  const base = new URL(preview + '/')
  const url = new URL(value, parent)
  assert.equal(url.origin, base.origin, `${label} must be same-origin`)
  assert.ok(url.pathname.startsWith(base.pathname), `${label} must stay in its preview scope`)
  return url.href
}

async function get(url, headers = {}) {
  assert.equal(new URL(url).origin, origin, 'refusing to send a request outside the fixture network')
  const response = await fetch(url, { headers, redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  if (response.status === 302) return fetchStorageRedirect(response, headers)
  if (response.ok) assert.equal(mediaType(response), 'application/json', 'control returned file bytes')
  return response
}

async function waitFor(fn, label, timeout = waitMs) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    const result = await fn()
    if (result) return result
    await delay(500)
  }
  assert.fail(`timed out waiting for ${label}`)
}

async function manifest(preview, required) {
  return waitFor(async () => {
    const response = await get(preview + '/media.json')
    assert.equal(response.status, 200, 'media manifest must be available')
    assert.equal(mediaType(response), 'application/json', 'manifest Content-Type')
    const value = await response.json()
    assert.ok(['ready', 'failed', 'pending', 'original'].includes(value.state), 'unknown rendition state')
    assert.notEqual(value.state, 'failed', 'rendition worker reported failure')
    // A poster or storyboard can publish while the requested playback asset is pending.
    if (value.state !== 'ready' || value[required] === undefined) return null
    const url = relativeResource(preview, value[required], required)
    return { value, url }
  }, `${required} rendition`)
}

function mediaType(response) { return (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() }
function isWebp(bytes) { return bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' }

async function bytes(url, acceptedTypes, label) {
  const response = await get(url)
  assert.equal(response.status, 200, `${label} HTTP status`)
  assert.ok(acceptedTypes.includes(mediaType(response)), `${label} Content-Type: ${mediaType(response)}`)
  assert.match(response.headers.get('cache-control') || '', /\b(?:private|no-store)\b/i, `${label} must not enter a shared cache`)
  const body = Buffer.from(await response.arrayBuffer())
  assert.ok(body.length, `${label} is empty`)
  return body
}

async function checkRanges(url, full, label) {
  const end = full.length - 1
  assert.ok(end >= 128, `${label} fixture is too small`)
  for (const [range, start, stop] of [
    ['bytes=0-127', 0, 127],
    ['bytes=128-', 128, end],
    ['bytes=-64', end - 63, end],
  ]) {
    const response = await get(url, { Range: range })
    assert.equal(response.status, 206, `${label} ${range} must be partial, not a mislabeled full body`)
    assert.ok(['video/mp4', 'video/iso.segment'].includes(mediaType(response)), `${label} range Content-Type`)
    assert.equal(response.headers.get('content-range'), `bytes ${start}-${stop}/${full.length}`, `${label} Content-Range`)
    const part = Buffer.from(await response.arrayBuffer())
    assert.equal(Number(response.headers.get('content-length')), stop - start + 1, `${label} Content-Length`)
    assert.ok(part.equals(full.subarray(start, stop + 1)), `${label} range bytes differ from the original`)
  }
  const response = await get(url, { Range: `bytes=${full.length + 100}-` })
  assert.equal(response.status, 416, `${label} unsatisfiable range`)
  // RFC 9110 recommends but does not require Content-Range on 416. If the
  // provider supplies one, it must be accurate; a 200 or 206 is never valid.
  const unsatisfiedRange = response.headers.get('content-range')
  if (unsatisfiedRange !== null) assert.equal(unsatisfiedRange, `bytes */${full.length}`, `${label} unsatisfiable Content-Range`)
  await response.arrayBuffer()
}

async function deny(url, label, headers = {}, method = 'GET') {
  assert.equal(new URL(url).origin, origin)
  const response = await fetch(url, { method, headers: { 'Cache-Control': 'no-cache', ...headers },
    redirect: 'manual', signal: AbortSignal.timeout(30_000) })
  assert.ok([401, 403, 404, 410].includes(response.status), `${label} must be denied (HTTP ${response.status})`)
  await response.arrayBuffer()
}

function png() {
  const chunk = (tag, body) => {
    const result = Buffer.alloc(body.length + 12)
    result.writeUInt32BE(body.length)
    result.write(tag, 4)
    body.copy(result, 8)
    result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4)
    return result
  }
  const width = 2000, height = 1200
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width); header.writeUInt32BE(height, 4)
  header[8] = 8; header[9] = 2
  const stride = 1 + width * 3
  const pixels = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const p = y * stride + 1 + x * 3
    pixels[p] = x < width / 2 ? 220 : 20
    pixels[p + 1] = y < height / 2 ? 35 : 190
    pixels[p + 2] = 75
  }
  // Uncompressed IDAT makes the source much larger than the normal WebP
  // rendition and guarantees it exceeds the 1600px preview profile.
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

async function makeFixtures() {
  const dir = await mkdtemp(join(tmpdir(), 'media-e2e-'))
  try {
    const video = join(dir, 'fixture.mp4')
    const direct = join(dir, 'direct.mp4')
    // Synthetic silent MP4/MPEG-4 Part 2 requires an H.264 HLS rendition;
    // the source must exceed the 720p box to produce two playable tiers.
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=1920x1080:rate=15',
      '-t', '10', '-an', '-c:v', 'mpeg4', '-threads', '2', '-q:v', '4',
      '-pix_fmt', 'yuv420p', '-g', '30', '-sc_threshold', '0', '-movflags', '+faststart', video], { timeout: 120_000 })
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=15',
      '-t', '10', '-an', '-c:v', 'libx264', '-threads', '2', '-preset', 'ultrafast', '-crf', '22',
      '-pix_fmt', 'yuv420p', '-g', '30', '-sc_threshold', '0', '-movflags', '+faststart', direct], { timeout: 120_000 })
    return { image: png(), video: await readFile(video), direct: await readFile(direct) }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

async function makeAnimation(extension) {
  const dir = await mkdtemp(join(tmpdir(), 'animation-e2e-'))
  try {
    for (const [index, color] of [[0, [240, 15, 15]], [1, [15, 15, 240]], [2, [15, 240, 15]]]) {
      const pixels = Buffer.alloc(96 * 64 * 3).fill(Buffer.from(color))
      for (let frame = index * 4; frame < (index + 1) * 4; frame++) {
        await writeFile(join(dir, `frame-${frame}.ppm`), Buffer.concat([Buffer.from('P6\n96 64\n255\n'), pixels]))
      }
    }
    const output = join(dir, `fixture.${extension}`)
    const codec = extension === 'webp' ? ['-c:v', 'libwebp_anim', '-lossless', '1'] : []
    execFileSync('ffmpeg', ['-v', 'error', '-framerate', '2', '-i', join(dir, 'frame-%d.ppm'),
      ...codec, '-loop', '0', output], { timeout: 30_000 })
    return await readFile(output)
  } finally { await rm(dir, { recursive: true, force: true }) }
}

async function centerPixel(locator) {
  return locator.evaluate(element => {
    const canvas = document.createElement('canvas')
    canvas.width = 1; canvas.height = 1
    const context = canvas.getContext('2d')
    context.drawImage(element, 0, 0, 1, 1)
    return Array.from(context.getImageData(0, 0, 1, 1).data)
  })
}

const isBlue = ([red, green, blue]) => red < 70 && green < 70 && blue > 175

function timedDetection(task, regions, revision = '1') {
  const box = [0.15, 0.2, 0.45, 0.5]
  const updatedAt = '2026-01-01T00:00:00.000Z'
  return {
    id: `fixture-${task}-${revision}`, resultId: `result-${task}-${revision}`, task, status: 'completed', attempt: 1,
    profileId: task === 'face.analysis' ? revision.padStart(64, '0') : null,
    modelId: 'synthetic', modelRevision: revision, updatedAt, multiFrame: true,
    published: { modelId: 'synthetic', modelRevision: revision, completedAt: updatedAt, taxonomyVersion: 1 },
    output: { detections: regions.map(([label, timestampMs]) => ({
      box: { label, box, score: 0.95 }, isFace: task === 'face.analysis',
      frames: [{ frameIndex: 1, timestampMs, box, score: 0.95 }],
    })) },
  }
}

async function withTimedResults({ page, file, tasks, video, verify }) {
  const endpoint = `${api}/system/ai/files/${file.id}/results`
  const handler = route => route.fulfill({ json: { tasks } })
  const policyEndpoint = `${api}/system/ai/policy`
  const policyHandler = route => route.fulfill({ json: { videoFaceEnabled: true } })
  const mockVideoPolicy = video && !state.useLiveVideoPolicy
  await page.route(endpoint, handler)
  if (mockVideoPolicy) await page.route(policyEndpoint, policyHandler)
  try {
    await page.goto(origin + '/gallery')
    await page.getByRole('button', { name: `Preview ${video ? 'video' : 'photo'}: ${file.name}` }).click()
    const dialog = page.locator('dialog.media-viewer[open]')
    try {
      await dialog.getByRole('button', { name: 'File details', exact: true }).click()
      await dialog.getByRole('button', { name: 'AI results', exact: true }).click()
      await dialog.getByRole('button', { name: /^Face analysis/ }).click()
      await verify(dialog)
    } finally { await dialog.getByRole('button', { name: 'Close preview' }).click() }
  } finally {
    if (mockVideoPolicy) await page.unroute(policyEndpoint, policyHandler)
    await page.unroute(endpoint, handler)
  }
}

async function showDetectionRow(dialog, label) {
  const row = dialog.getByRole('listitem').filter({ hasText: label })
  await row.getByText('View frame details', { exact: true }).click()
  await row.getByRole('button', { name: new RegExp(`^Show ${label} at `) }).click()
}

async function upload(page, name, mimeType, buffer) {
  await page.getByRole('button', { name: 'Upload', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Upload files' })
  await dialog.locator('input[type=file]').setInputFiles({ name, mimeType, buffer })
  await dialog.getByRole('button', { name: 'Upload', exact: true }).click()
  await page.getByRole('button', { name: `Open ${name} menu` }).waitFor({ timeout: 120_000 })
}

async function checkMedium(page, data) {
  const decoded = await page.evaluate(async data => {
    const blob = new Blob([Uint8Array.from(atob(data), c => c.charCodeAt(0))], { type: 'image/webp' })
    const image = await createImageBitmap(blob)
    const canvas = document.createElement('canvas')
    canvas.width = image.width; canvas.height = image.height
    const context = canvas.getContext('2d')
    context.drawImage(image, 0, 0)
    const first = Array.from(context.getImageData(100, 100, 1, 1).data)
    const last = Array.from(context.getImageData(image.width - 100, image.height - 100, 1, 1).data)
    const result = { width: image.width, height: image.height, first, last }
    image.close()
    return result
  }, data.toString('base64'))
  assert.deepEqual([decoded.width, decoded.height], [1600, 960])
  assert.ok(decoded.first[0] > 150 && decoded.first[1] < 80, 'preview must contain the red top-left of the fixture')
  assert.ok(decoded.last[0] < 80 && decoded.last[1] > 140, 'preview must contain the green bottom-right of the fixture')
}

async function visibleImage(page, selector) {
  await waitFor(() => page.evaluate(selector => {
    const image = document.querySelector(selector)
    return !!image && image.complete && image.naturalWidth === 1600 && image.naturalHeight === 960
  }, selector), 'decoded 1600px image in the viewer', 40_000)
}

async function verifyVideo(page, selector, label) {
  const video = page.locator(selector)
  await video.waitFor({ state: 'visible', timeout: 30_000 })
  assert.ok(await video.evaluate(element => !!element.closest('.video-skin')?.querySelector('.media-play-button')), `${label} must mount the enhanced controls`)
  const presented = () => video.evaluate(element => new Promise((resolve, reject) => {
    if (!element.requestVideoFrameCallback) return reject(new Error('requestVideoFrameCallback is required to verify presentation'))
    const timer = setTimeout(() => reject(new Error('video frame was not presented')), 15_000)
    element.requestVideoFrameCallback(() => { clearTimeout(timer); resolve() })
  }))
  await video.evaluate(element => { element.muted = true })
  await page.locator('.video-skin .media-play-button:visible').first().click({ timeout: 15_000 })
  try {
    await waitFor(() => video.evaluate(element => element.videoWidth > 0 && element.readyState >= 2 && element.currentTime > 0.2), `${label} first rendered frame`, 40_000)
  } catch (error) {
    // State only; never print currentSrc, which can be a bearer URL.
    const details = await video.evaluate(element => ({ paused: element.paused, ended: element.ended,
      time: element.currentTime, duration: element.duration, readyState: element.readyState,
      networkState: element.networkState, width: element.videoWidth, mediaError: element.error?.code ?? null }))
    throw new Error(`${label} did not start: ${JSON.stringify(details)}`, { cause: error })
  }
  await presented()
  const before = await video.evaluate(element => element.currentTime)
  await video.evaluate(element => { element.currentTime = 6 })
  await waitFor(() => video.evaluate(element => !element.seeking && element.readyState >= 2 && element.currentTime >= 5.8), `${label} seek`, 40_000)
  assert.ok(before < 5, `${label} must seek rather than naturally advance`)
  const after = await video.evaluate(element => element.currentTime)
  await waitFor(() => video.evaluate((element, after) => !element.paused && element.currentTime > after + 0.2, after), `${label} playback after seek`, 15_000)
  await presented()
}

const playlistTypes = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']
const segmentTypes = ['video/mp4', 'video/iso.segment']
async function inspectHls(preview) {
  const info = await manifest(preview, 'hls')
  const master = (await bytes(info.url, playlistTypes, 'HLS master')).toString('utf8')
  assert.match(master, /^#EXTM3U/m)
  assert.match(master, /^#EXT-X-STREAM-INF:/m)
  const variants = master.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  assert.ok(variants.length, 'master must reference a variant')
  const resources = [preview, preview + '/media.json', info.url]
  if (info.value.poster) resources.push(relativeResource(preview, info.value.poster, 'poster'))
  let firstSegment
  for (const name of variants) {
    const variant = childResource(preview, info.url, name, 'variant')
    resources.push(variant)
    const list = (await bytes(variant, playlistTypes, 'HLS variant')).toString('utf8')
    assert.match(list, /^#EXTM3U/m)
    assert.match(list, /^#EXT-X-ENDLIST/m, 'VOD playlist must be complete')
    const map = list.match(/^#EXT-X-MAP:.*\bURI="([^"]+)"/m)
    assert.ok(map, 'fragmented MP4 playlist must contain an initialization resource')
    const init = childResource(preview, variant, map[1], 'HLS init')
    await bytes(init, segmentTypes, 'HLS init')
    resources.push(init)
    const segments = list.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    assert.ok(segments.length >= 2, 'fixture must span multiple HLS segments')
    for (const name of segments) {
      const url = childResource(preview, variant, name, 'HLS segment')
      const data = await bytes(url, segmentTypes, 'HLS segment')
      resources.push(url)
      firstSegment ??= { url, data }
    }
  }
  if (info.value.poster) {
    const poster = await bytes(relativeResource(preview, info.value.poster, 'poster'), ['image/webp'], 'video poster')
    assert.ok(isWebp(poster))
  }
  return { resources, firstSegment }
}

beforeAll(async () => {
  state.fixtures = await makeFixtures()
  const bucket = 'media-e2e-' + randomUUID()
  assert.equal((await fetch(`https://s3:5000/${bucket}`, { method: 'PUT' })).ok, true)
  const register = address => json('/auth/register', null, 'POST', { email: address, name: 'Media fixture', password }, 201)
  state.owner = (await register(ownerEmail)).accessToken
  state.other = (await register(`${randomUUID()}@example.invalid`)).accessToken
  await json('/connected-accounts/s3', state.owner, 'POST', {
    name: 'Isolated media fixture', endpoint: 'https://s3:5000', bucket, region: 'us-east-1',
    forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test',
  }, 201)
  state.db = await mysql.createConnection({ host: 'mysql', user: 'root', password: 'disposable-test-only', database: 'isolated' })
  state.browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true,
    args: ['--no-sandbox', `--unsafely-treat-insecure-origin-as-secure=${origin}`] })
  state.ownerContext = await state.browser.newContext({ serviceWorkers: 'block' })
  state.page = await state.ownerContext.newPage()
  state.pageErrors = []
  state.page.on('pageerror', error => state.pageErrors.push(error.name))
  state.page.setDefaultTimeout(20_000)
  await state.page.goto(origin + '/login')
  await state.page.getByLabel('Email', { exact: true }).fill(ownerEmail)
  await state.page.getByLabel('Password', { exact: true }).fill(password)
  await state.page.getByRole('button', { name: 'Login', exact: true }).click()
  await state.page.waitForURL('**/all-files')
  await upload(state.page, 'media-e2e.png', 'image/png', state.fixtures.image)
  await upload(state.page, 'media-e2e.mp4', 'video/mp4', state.fixtures.video)
  await upload(state.page, 'media-direct.mp4', 'video/mp4', state.fixtures.direct)
  const files = (await json('/files', state.owner)).files
  state.image = files.find(file => file.name === 'media-e2e.png')
  state.video = files.find(file => file.name === 'media-e2e.mp4')
  state.direct = files.find(file => file.name === 'media-direct.mp4')
  assert.ok(state.image && state.video && state.direct, 'all browser uploads must be published')
  await waitFor(async () => {
    const [[row]] = await state.db.execute('SELECT COUNT(*) AS done FROM files WHERE id IN (?, ?, ?) AND pending_sha256 IS NULL',
      [state.image.id, state.video.id, state.direct.id])
    return Number(row.done) === 3
  }, 'worker verified fixtures before authorizing shares')
  state.imagePrivate = await previewUrl(state.image.id)
  state.videoPrivate = await previewUrl(state.video.id)
  state.directPrivate = await previewUrl(state.direct.id)
  state.imageShare = await share(state.image.id)
  state.videoShare = await share(state.video.id)
  state.directShare = await share(state.direct.id)
  state.publicContext = await state.browser.newContext({ serviceWorkers: 'block' })
  state.publicPage = await state.publicContext.newPage()
  state.publicPage.on('pageerror', error => state.pageErrors.push(error.name))
  state.publicPage.setDefaultTimeout(20_000)
}, 240_000)

afterAll(async () => {
  await state.browser?.close()
  await state.db?.end()
  assert.deepEqual(state.pageErrors ?? [], [], 'browser must not raise uncaught page errors')
}, 30_000)

test('session restoration centers a single loading spinner until the page is ready', async () => {
  const { page } = state
  const gate = Promise.withResolvers()
  await page.route('**/auth/refresh', async route => {
    await gate.promise
    await route.continue()
  }, { times: 1 })
  try {
    await page.goto(origin + '/all-files', { waitUntil: 'domcontentloaded' })
    const loading = page.getByRole('status', { name: 'Restoring session' })
    await loading.waitFor()
    const centered = await loading.evaluate(element => {
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      return rect.width === innerWidth && rect.height === innerHeight && style.display === 'grid' &&
        style.placeItems === 'center' && getComputedStyle(element, '::before').borderRadius === '50%'
    })
    assert.equal(centered, true)
  } finally { gate.resolve() }
  await page.locator('.page-loading').waitFor({ state: 'detached' })
  await page.getByRole('button', { name: 'Upload', exact: true }).waitFor()
}, 90_000)

test('private medium is authorized, decoded WebP and matches the manifest', async () => {
  const medium = `${api}/files/${state.image.id}/medium`
  await deny(medium, 'anonymous medium')
  await deny(medium, 'cross-account medium', { Authorization: `Bearer ${state.other}` })
  await deny(`${api}/files/${state.image.id}/preview-token`, 'cross-account preview token', { Authorization: `Bearer ${state.other}` }, 'POST')
  const initial = await get(medium, { Authorization: `Bearer ${state.owner}` })
  assert.ok([200, 202].includes(initial.status), 'cold medium must be WebP or 202 pending')
  if (initial.status === 200) {
    assert.equal(mediaType(initial), 'image/webp')
    assert.ok(isWebp(Buffer.from(await initial.arrayBuffer())))
  } else {
    await initial.arrayBuffer()
  }
  const info = await manifest(state.imagePrivate, 'image')
  const direct = await waitFor(async () => {
    const response = await get(medium, { Authorization: `Bearer ${state.owner}` })
    if (response.status === 202) { await response.arrayBuffer(); return null }
    assert.equal(response.status, 200, 'medium must return WebP or 202 pending')
    assert.equal(mediaType(response), 'image/webp')
    assert.match(response.headers.get('cache-control') || '', /\b(?:private|no-store)\b/i, 'medium must not enter a shared cache')
    return Buffer.from(await response.arrayBuffer())
  }, 'authenticated medium')
  const viaPreview = await bytes(info.url, ['image/webp'], 'private image rendition')
  assert.ok(isWebp(direct) && isWebp(viaPreview), 'both image paths must return actual WebP')
  assert.ok(direct.equals(viaPreview), 'authenticated medium and capability must serve the same rendition')
  await checkMedium(state.page, direct)
  await checkMedium(state.page, viaPreview)
  assert.ok(viaPreview.length < state.fixtures.image.length, 'medium should transfer fewer bytes than this large original')
}, 220_000)

test('private and anonymous public viewers display a ready medium without fetching the original', async () => {
  const publicImage = await manifest(state.imageShare.preview, 'image')
  const output = await bytes(publicImage.url, ['image/webp'], 'public image rendition')
  await checkMedium(state.page, output)
  await state.page.goto(origin + '/gallery')
  const tile = state.page.getByRole('button', { name: 'Preview photo: media-e2e.png' })
  await tile.locator('.private-thumbnail[data-ready="true"] img').waitFor({ timeout: 60_000 })
  let originals = 0
  const privateOriginal = request => {
    if (/\/api\/files\/preview\/[^/]+$/.test(new URL(request.url()).pathname)) originals++
  }
  state.page.on('request', privateOriginal)
  try {
    await tile.click()
    await visibleImage(state.page, 'dialog img[alt="media-e2e.png"]')
    assert.equal(originals, 0, 'opening a ready private medium must not request the original')
    await state.page.keyboard.press('Escape')
  } finally { state.page.off('request', privateOriginal) }
  let publicOriginals = 0
  const publicOriginal = request => {
    if (/\/api\/public\/files\/[^/]+\/preview$/.test(new URL(request.url()).pathname)) publicOriginals++
  }
  state.publicPage.on('request', publicOriginal)
  try {
    await state.publicPage.goto(state.imageShare.page)
    await visibleImage(state.publicPage, 'img[alt="media-e2e.png"]')
    assert.equal(publicOriginals, 0, 'opening a ready public medium must not request the original')
  } finally { state.publicPage.off('request', publicOriginal) }
}, 180_000)

test('both inline Original routes reject unprepared video without issuing an S3 redirect', async () => {
  const token = await json(`/files/${state.video.id}/preview-token`, state.owner, 'POST', undefined, 201)
  assert.equal(token.directUrl, undefined)
  for (const url of [apiUrl(token.path), state.videoShare.preview]) {
    const response = await fetch(url, { redirect: 'manual' })
    assert.equal(response.status, 409)
    assert.equal(response.headers.get('location'), null)
    assert.equal((await response.json()).code, 'VIDEO_PREVIEW_NOT_READY')
  }
  // The fixture stands in for an already-published Compression result. Use
  // the current generation, never a blanket marker or a filename condition.
  const [[file]] = await state.db.execute(`SELECT user_id, id, provider, connected_account_id, provider_file_id, checksum,
    CAST(size_bytes AS CHAR) AS size, LOWER(mime_type) AS mime FROM files WHERE id = ?`, [state.video.id])
  const version = createHash('sha256').update(JSON.stringify([
    file.user_id, file.id, file.provider, file.connected_account_id, file.provider_file_id, file.checksum, file.size, file.mime,
  ])).digest('hex')
  await state.db.execute('UPDATE files SET compressedVersion = ? WHERE id = ?', [version, state.video.id])
})

test('private and public original video support bounded, open, suffix and unsatisfiable ranges', async () => {
  await manifest(state.videoPrivate, 'hls')
  await waitFor(async () => (await (await get(`${state.directPrivate}/media.json`)).json()).safeOriginal === true, 'direct video inspection')
  await checkRanges(state.videoPrivate, state.fixtures.video, 'private original')
  await checkRanges(state.videoShare.preview, state.fixtures.video, 'public original')
  await checkRanges(state.directPrivate, state.fixtures.direct, 'private compatible original')
  await checkRanges(state.directShare.preview, state.fixtures.direct, 'public compatible original')
}, 90_000)

test('compatible direct video plays and seeks in the private viewer', async () => {
  await state.page.goto(origin + '/gallery')
  await state.page.getByRole('button', { name: 'Preview video: media-direct.mp4' }).click()
  await verifyVideo(state.page, 'dialog video', 'private direct video')
  await state.page.keyboard.press('Escape')
}, 120_000)

test('preview shortcuts work before any player click and fullscreen survives item navigation', async () => {
  const { page } = state
  await page.goto(origin + '/gallery')
  await page.getByRole('button', { name: 'Preview video: media-direct.mp4' }).click()
  const dialog = page.locator('dialog.media-viewer[open]')
  const skin = dialog.locator('.video-skin')
  const video = skin.locator('video')
  await video.waitFor()
  await waitFor(() => video.evaluate(el => el.readyState >= 2), 'video ready for shortcuts', 10000)
  await page.keyboard.press('Space')
  await waitFor(() => video.evaluate(el => !el.paused), 'play without clicking player', 5000)
  await page.keyboard.press('Space')
  await waitFor(() => video.evaluate(el => el.paused), 'pause without clicking player', 5000)
  await page.keyboard.press('ArrowRight')
  await waitFor(() => video.evaluate(el => el.currentTime > 1), 'seek forward', 5000)
  await page.keyboard.press('ArrowLeft')
  await waitFor(() => video.evaluate(el => el.currentTime < 1), 'seek backward', 5000)
  await page.keyboard.press('f')
  const host = dialog.locator('.media-player-host:fullscreen')
  await host.waitFor()
  const next = host.getByRole('button', { name: 'Next item' })
  const prev = host.getByRole('button', { name: 'Previous item' })
  await next.waitFor()
  await prev.waitFor()
  const forward = await next.isEnabled()
  const title = dialog.locator('header h2')
  const initial = await title.textContent()
  const stableButton = await next.elementHandle()
  await page.keyboard.press('Space')
  await page.mouse.move(2, 2)
  await skin.evaluate(el => el.blur())
  await host.locator('.video-skin:not([data-controls-visible])').waitFor({ timeout: 10000 })
  const arrow = forward ? next : prev
  assert.ok(await arrow.evaluate(el => {
    const rect = el.getBoundingClientRect()
    return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  }), 'fullscreen navigation remains clickable when playback controls fade')
  await page.keyboard.press(forward ? 'Shift+n' : 'Shift+p')
  await waitFor(async () => await title.textContent() !== initial, 'fullscreen navigation shortcut', 5000)
  await host.waitFor()
  assert.ok(await stableButton.evaluate(el => el.isConnected), 'navigation survives player replacement')
  await page.keyboard.press(forward ? 'Shift+p' : 'Shift+n')
  await waitFor(async () => await title.textContent() === initial, 'return to previous item with shortcut', 5000)
  await host.locator('.video-skin:focus').waitFor()
  await (forward ? next : prev).click()
  await waitFor(async () => await title.textContent() !== initial, 'fullscreen chevron advances', 5000)
  await (forward ? prev : next).click()
  await waitFor(async () => await title.textContent() === initial, 'fullscreen chevron', 5000)
  await host.locator('.video-skin:focus').waitFor()
  await page.keyboard.press('f')
  await host.waitFor({ state: 'detached' })
  await dialog.getByRole('button', { name: 'Close preview' }).click()
}, 90_000)

async function verifyPlayhead(marker) {
  const dot = await marker.boundingBox()
  assert.ok(dot.width <= 6 && dot.height <= 6)
  await waitFor(() => marker.evaluate(el => {
    const thumb = el.closest('.media-time-slider').querySelector('.media-time-slider-thumb')
    const center = node => node.getBoundingClientRect().left + node.getBoundingClientRect().width / 2
    return Math.abs(center(thumb) - center(el)) < 1 && getComputedStyle(thumb).opacity === '1'
  }), 'white Video.js playhead centered on detection', 5000)
}

test('compatible direct video plays and seeks in the public viewer', async () => {
  await state.publicPage.goto(state.directShare.page)
  await verifyVideo(state.publicPage, 'video', 'public direct video')
}, 120_000)

for (const extension of ['gif', 'webp']) {
  test(`animated ${extension} plays, pauses, seeks and captures a decoded frame as thumbnail`, async () => {
    const { page, owner } = state
    const name = `media-animated.${extension}`
    await page.goto(origin + '/all-files')
    await upload(page, name, `image/${extension}`, await makeAnimation(extension))
    const file = (await json('/files', owner)).files.find(item => item.name === name)
    assert.ok(file, 'animation upload must be published')
    await page.goto(origin + '/gallery')
    const timing = await json(`/files/${file.id}/preview-token`, owner, 'POST', undefined, 201)
    assert.ok(timing.animationDelaysMs?.length > 1, 'upload must publish the whole animation timing index')
    const total = timing.animationDelaysMs.reduce((sum, delay) => sum + delay, 0) / 1000
    assert.ok(total > 4)
    const gate = Promise.withResolvers()
    const access = Promise.withResolvers()
    await page.route('**/files/*/preview-token', async route => {
      await access.promise
      await route.continue()
    }, { times: 1 })
    let requests = 0
    const original = /\/files\/preview\/[^/?]+(?:\?.*)?$/
    const stall = async route => {
      requests++
      await gate.promise
      await route.continue()
    }
    await page.route(original, stall)
    await page.getByRole('button', { name: `Preview photo: ${name}` }).click()
    const dialog = page.locator('dialog.media-viewer[open]')
    const canvas = dialog.locator('.media-stage canvas')
    const skin = dialog.locator('.video-skin.folio-video-media')
    try {
      await skin.locator('.media-time-slider').waitFor({ timeout: 5000 })
      assert.equal(requests, 0)
      assert.equal(await dialog.locator('img.media-image-layer').count(), 0)
      assert.ok(await skin.evaluate(el => el === document.activeElement))
      await page.keyboard.press('Space')
      access.resolve()
      await waitFor(() => requests === 1, 'one original download', 5000)
      await waitFor(async () => Number(await skin.locator('.media-time-slider [role=slider]').getAttribute('aria-valuemax')) === total,
        'final timeline duration before any original bytes', 5000)
    } finally { access.resolve(); gate.resolve() }
    await canvas.waitFor()
    await waitFor(async () => isBlue(await centerPixel(canvas)), 'queued play during animation loading', 10000)
    await page.keyboard.press('Space')
    await skin.locator('.media-play-button[data-paused]').first().waitFor()
    assert.equal(requests, 1)
    await page.unroute(original, stall)
    assert.equal(Number(await skin.locator('.media-time-slider [role=slider]').getAttribute('aria-valuemax')), total)
    await page.keyboard.press('ArrowLeft')
    assert.equal(await dialog.locator('.animation-controls, .animation-thumbnail-actions, input[type=range]').count(), 0)
    const play = skin.locator('.media-play-button:visible').first()
    const pause = skin.locator('.media-play-button:not(.video-controls-center-play)').last()
    await skin.locator('.folio-video-actions [aria-label=Settings]').click()
    await skin.getByRole('button', { name: 'Use this frame as thumbnail' }).waitFor()
    await page.keyboard.press('Escape')
    await pause.click()
    await pause.waitFor()
    await waitFor(async () => isBlue(await centerPixel(canvas)), 'blue frame during playback', 15_000)
    await skin.hover()
    await pause.click()
    await skin.locator('.media-play-button[data-paused]').first().waitFor()
    const timeline = skin.locator('.media-time-slider').first()
    const bounds = await timeline.boundingBox()
    assert.ok(bounds, 'seek slider must be visible')
    await timeline.click({ position: { x: 2, y: bounds.height / 2 } })
    await waitFor(async () => {
      const [red, green, blue] = await centerPixel(canvas)
      return red > 175 && green < 70 && blue < 70
    }, 'paused red frame after seeking to start', 15_000)
    await timeline.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } })
    await waitFor(async () => isBlue(await centerPixel(canvas)), 'paused blue frame after seek', 15_000)
    await play.waitFor()
    await dialog.getByRole('button', { name: 'Use current frame as thumbnail' }).click()
    const editor = dialog.locator('.thumbnail-editor')
    await editor.locator('.thumbnail-editor-frame').waitFor()
    assert.ok(isBlue(await centerPixel(editor.locator('.thumbnail-editor-art img'))), 'thumbnail editor must decode the selected blue frame')
    await editor.getByRole('button', { name: 'Save position' }).click()
    await editor.waitFor({ state: 'hidden' })
    await dialog.getByRole('button', { name: 'Close preview' }).click()
    const selected = await waitFor(async () => {
      const value = await json(`/files/${file.id}/thumbnail-settings`, owner)
      assert.notEqual(value.status, 'failed', 'animation thumbnail extraction failed')
      return value.status === 'ready' && value.timestampMs !== null && value
    }, 'persisted animation thumbnail')
    assert.ok(selected.timestampMs >= 2000 && selected.timestampMs < 4000)
    const thumbnail = await get(`${api}/files/${file.id}/thumbnail?v=${selected.thumbnailVersion}`, {
      Authorization: `Bearer ${owner}`,
    })
    assert.equal(thumbnail.status, 200)
    const encoded = Buffer.from(await thumbnail.arrayBuffer()).toString('base64')
    const pixel = await page.evaluate(async data => {
      const img = new Image()
      img.src = `data:image/webp;base64,${data}`
      await img.decode()
      const context = document.createElement('canvas').getContext('2d')
      context.drawImage(img, 0, 0, 1, 1)
      return Array.from(context.getImageData(0, 0, 1, 1).data)
    }, encoded)
    assert.ok(isBlue(pixel), 'published thumbnail must match the chosen frame')

    await withTimedResults({ page, file, video: false, tasks: [
      { task: 'face.analysis', jobs: [
        timedDetection('face.analysis', [['Synthetic face', 2000]]),
        timedDetection('face.analysis', [['Alternate face', 4000]], '2'),
      ] },
      { task: 'image.object_detection', jobs: [timedDetection('image.object_detection', [
        ['Synthetic object', 4000], ['Same time', 2000],
      ])] },
    ], verify: async viewer => {
      const markers = viewer.getByTestId('detection-markers')
      const overlay = viewer.getByTestId('timed-overlay')
      const face = markers.getByRole('button', { name: 'Show face at 2000 ms' })
      const object = markers.getByRole('button', { name: 'Show object at 2000 ms' })
      await face.waitFor()
      assert.ok(await face.evaluate(el => !!el.closest('.video-skin .media-time-slider')))
      const facePosition = await face.boundingBox()
      assert.equal(await markers.getByRole('button').count(), 1, 'only the selected face profile owns the timeline')
      assert.equal(await face.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(153, 237, 185)')
      await showDetectionRow(viewer, 'Synthetic face')
      await overlay.getByText('Synthetic face', { exact: true }).waitFor()
      await verifyPlayhead(face)
      assert.ok(isBlue(await centerPixel(canvas)), 'the face result must display the blue frame')
      await viewer.getByLabel('Face analysis profile').selectOption('fixture-face.analysis-2')
      await markers.getByRole('button', { name: 'Show face at 4000 ms' }).waitFor()
      assert.equal(await face.count(), 0, 'switching face profiles removes previous markers')
      await showDetectionRow(viewer, 'Alternate face')
      await overlay.getByText('Alternate face', { exact: true }).waitFor()
      assert.equal(await overlay.getByText('Synthetic face', { exact: true }).count(), 0)
      await viewer.getByRole('button', { name: /^Object detection/ }).click()
      await object.waitFor()
      assert.equal((await object.boundingBox()).x, facePosition.x, 'markers for the same timestamp align across results')
      assert.equal(await object.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 208, 128)')
      await markers.getByRole('button', { name: 'Show object at 4000 ms' }).click()
      await overlay.getByText('Synthetic object', { exact: true }).waitFor()
      await verifyPlayhead(markers.getByRole('button', { name: 'Show object at 4000 ms' }))
      assert.equal(await overlay.getByText('Synthetic face', { exact: true }).count(), 0)
      const [red, green, blue] = await centerPixel(canvas)
      assert.ok(red < 70 && green > 175 && blue < 70, 'the object marker must display the green frame')
      await viewer.locator('.video-skin .media-play-button:visible').first().waitFor()
      await viewer.getByRole('button', { name: 'Hide boxes', exact: true }).click()
      await overlay.waitFor({ state: 'hidden' })
    } })
  }, 220_000)
}

test('video face-only results seek to a paused frame, overlay it, and clear on seek away', async () => {
  await withTimedResults({ page: state.page, file: state.direct, video: true,
    tasks: [{ task: 'face.analysis', jobs: [timedDetection('face.analysis', [['Synthetic face', 2000]])] }], verify: async dialog => {
      const video = dialog.locator('video')
      const overlay = dialog.getByTestId('timed-overlay')
      const markers = dialog.getByTestId('detection-markers')
      const face = markers.getByRole('button', { name: 'Show face at 2000 ms' })
      await face.waitFor()
      assert.equal(await markers.getByRole('button').count(), 1)
      await showDetectionRow(dialog, 'Synthetic face')
      await waitFor(() => video.evaluate(el => el.paused && !el.seeking && Math.abs(el.currentTime - 2) < 0.05), 'paused video face frame', 15_000)
      await overlay.getByText('Synthetic face', { exact: true }).waitFor()
      await verifyPlayhead(face)
      await video.evaluate(el => { el.currentTime = 5 })
      await waitFor(() => video.evaluate(el => !el.seeking && Math.abs(el.currentTime - 5) < 0.05), 'video frame without a detection', 15_000)
      await overlay.waitFor({ state: 'hidden' })
      await face.click()
      await verifyPlayhead(face)
      await waitFor(() => video.evaluate(el => el.paused && !el.seeking && Math.abs(el.currentTime - 2) < 0.05), 'marker seeks back to face', 10_000)
      await overlay.getByText('Synthetic face', { exact: true }).waitFor()
    } })
}, 90_000)

test('private and public HLS playlists, init and all segments are accessible and byte-ranged', async () => {
  const privateHls = await inspectHls(state.videoPrivate)
  const publicHls = await inspectHls(state.videoShare.preview)
  await checkRanges(privateHls.firstSegment.url, privateHls.firstSegment.data, 'private HLS segment')
  await checkRanges(publicHls.firstSegment.url, publicHls.firstSegment.data, 'public HLS segment')
}, 240_000)

test('private HLS preloads while the engine is still loading, then both viewers play and seek', async () => {
  await inspectHls(state.videoPrivate)
  await state.page.goto(origin + '/gallery')
  let privateHlsRequests = 0
  const privateRequests = request => { if (/\.(m3u8|m4s)(?:\?|$)|\/segments\//.test(request.url())) privateHlsRequests++ }
  const hlsChunk = /\/assets\/hls(?:\.light)?-[^/?]+\.js(?:\?|$)/
  const engineGate = Promise.withResolvers()
  const startupParts = new Set()
  let waitingForEngine = false
  const delayEngine = async route => {
    waitingForEngine = true
    await engineGate.promise
    await route.continue()
  }
  const startupResponse = response => {
    if (!response.ok() || response.request().method() !== 'GET') return
    const part = new URL(response.url()).pathname.match(/\/1080p-(init\.mp4|segment-0001\.m4s)\//)?.[1]
    if (part) startupParts.add(part)
  }
  await state.page.route(hlsChunk, delayEngine, { times: 1 })
  state.page.on('request', privateRequests)
  state.page.on('response', startupResponse)
  try {
    await state.page.getByRole('button', { name: 'Preview video: media-e2e.mp4' }).click()
    await waitFor(() => waitingForEngine && startupParts.size === 2, 'direct startup downloads before HLS engine', 15_000)
    engineGate.resolve()
    await verifyVideo(state.page, 'dialog video', 'private video')
    const quality = state.page.locator('dialog select[aria-label="Video quality"]')
    const video = state.page.locator('dialog video')
    assert.deepEqual(await quality.locator('option').allTextContents(), ['1080p', '720p', 'Original'])
    assert.equal(await video.evaluate(element => element.videoHeight), 1080)
    await video.hover()
    await state.page.locator('dialog .video-controls-primary .folio-video-actions [aria-label=Settings]').click()
    const before = await video.evaluate(element => element.currentTime)
    await quality.selectOption({ label: '720p' })
    await waitFor(() => video.evaluate(element => element.videoHeight === 720), 'manual 720p frame', 20_000)
    assert.ok(await video.evaluate((element, time) => element.currentTime >= time - 0.25, before), 'quality change preserves playback position')
    await quality.selectOption({ label: '1080p' })
    await state.page.keyboard.press('Escape')
    await quality.waitFor({ state: 'hidden' })
    assert.ok(privateHlsRequests > 0, 'warm private 1080p playback should request HLS')
    await state.page.keyboard.press('Escape')
  } finally {
    engineGate.resolve()
    await state.page.unroute(hlsChunk, delayEngine)
    state.page.off('request', privateRequests)
    state.page.off('response', startupResponse)
  }
  let publicHlsRequests = 0
  const publicRequests = request => { if (/\.m3u8(?:\?|$)/.test(request.url())) publicHlsRequests++ }
  state.publicPage.on('request', publicRequests)
  try {
    await state.publicPage.goto(state.videoShare.page)
    await verifyVideo(state.publicPage, 'video', 'public video')
    assert.ok(publicHlsRequests > 0, 'warm public 1080p playback should request HLS')
  } finally { state.publicPage.off('request', publicRequests) }
}, 180_000)

test('private 1080p HLS crosses a fragment boundary and advances after seek with delayed storage', async () => {
  await manifest(state.videoPrivate, 'hls')
  const page = state.page
  await page.goto(origin + '/gallery')
  const open = page.getByRole('button', { name: 'Preview video: media-e2e.mp4' })
  await open.waitFor()
  const parts = new Set()
  let originals = 0
  const observe = request => {
    const url = new URL(request.url())
    if (url.origin === origin && /^\/api\/files\/preview\/[^/]+\/?$/.test(url.pathname)) originals++
  }
  // Add latency, not a bandwidth cap: sustained throughput below the fixed
  // rendition bitrate cannot support uninterrupted playback indefinitely.
  const storage = url => url.origin === 'https://s3:5000' && /\/1080p-segment-\d+\.m4s\//.test(url.pathname)
  const slowRead = async route => {
    if (route.request().method() === 'GET') {
      await delay(900)
      parts.add(new URL(route.request().url()).pathname.match(/segment-(\d+)/)[1])
    }
    await route.continue()
  }
  page.on('request', observe)
  await page.route(storage, slowRead)
  try {
    await open.click()
    const play = page.locator('dialog .video-skin .media-play-button:visible').first()
    await play.waitFor()
    const metrics = await play.evaluate(async button => {
      const video = button.closest('.video-skin').querySelector('video')
      video.muted = true
      const start = performance.now()
      let firstFrameMs = null
      let rebuffers = 0
      let crossedAt = null
      let resumedAt = null
      let seeking = false
      const waiting = () => { if (firstFrameMs !== null && !seeking && !video.seeking) rebuffers++ }
      video.addEventListener('waiting', waiting)
      const frameAt = target => new Promise(resolve => {
        const timer = setTimeout(() => { video.cancelVideoFrameCallback(id); resolve(null) }, 12_000)
        const frame = (_, { mediaTime }) => {
          firstFrameMs ??= Math.round(performance.now() - start)
          if (mediaTime < target || video.seeking || video.paused || video.readyState < 2) {
            id = video.requestVideoFrameCallback(frame)
            return
          }
          clearTimeout(timer)
          resolve(mediaTime)
        }
        let id = video.requestVideoFrameCallback(frame)
      })
      const crossed = frameAt(4.5) // Four-second fragments in the ten-second fixture.
      button.click()
      crossedAt = await crossed
      if (crossedAt !== null && crossedAt < 7) {
        seeking = true
        video.addEventListener('seeked', () => { seeking = false }, { once: true })
        video.currentTime = 8.25
        resumedAt = await frameAt(9)
      }
      video.removeEventListener('waiting', waiting)
      return { firstFrameMs, rebuffers, crossedAt, resumedAt, seeking, readyState: video.readyState,
        height: video.videoHeight, mediaError: video.error?.code ?? null }
    })
    console.log('Delayed storage playback', JSON.stringify({ ...metrics, delayedParts: parts.size, originals }))
    assert.equal(originals, 0, 'must not request Original')
    assert.ok(parts.has('0001') && parts.has('0002') && parts.has('0003'), 'delay must cover all three storage fragments')
    assert.equal(metrics.height, 1080)
    assert.equal(metrics.mediaError, null)
    assert.ok(metrics.crossedAt >= 4.5, 'present a frame beyond the first boundary within 12 seconds')
    assert.ok(!metrics.seeking && metrics.resumedAt >= 9, 'present another 750 ms of playback after seeking within 12 seconds')
  } finally {
    page.off('request', observe)
    await page.unroute(storage, slowRead)
    await page.keyboard.press('Escape')
  }
}, 90_000)

test('published private 720p plays across segment boundaries at 2.25 Mbps', async () => {
  await manifest(state.videoPrivate, 'hls')
  const page = state.page
  await page.goto(origin + '/gallery')
  await page.getByRole('button', { name: 'Preview video: media-e2e.mp4' }).click()
  const video = page.locator('dialog video')
  await waitFor(() => video.evaluate(el => el.videoHeight === 1080 && el.readyState >= 2), 'highest tier first frame')
  await video.evaluate(el => { el.pause(); el.muted = true; el.currentTime = 0 })
  await video.hover({ force: true })
  await page.locator('dialog .video-controls-primary .folio-video-actions [aria-label=Settings]').click()
  const cdp = await state.ownerContext.newCDPSession(page)
  try {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 250, downloadThroughput: 281_250, uploadThroughput: 281_250,
    })
    await page.locator('dialog select[aria-label="Video quality"]').selectOption({ label: '720p' })
    const metrics = await video.evaluate(async el => {
      const start = performance.now()
      let stalls = 0
      let first720FrameMs = null
      const waiting = () => { if (el.currentTime > 0.25 && !el.seeking) stalls++ }
      el.addEventListener('waiting', waiting)
      try {
        // A paused Chromium video can retain the previous decoded frame until it plays again.
        void el.play().catch(() => {})
        const reached = await new Promise(resolve => {
          let id = 0
          const timer = setTimeout(() => { el.cancelVideoFrameCallback(id); resolve(false) }, 20_000)
          function frame(_, { mediaTime }) {
            if (el.videoHeight === 720 && !el.seeking) {
              first720FrameMs ??= Math.round(performance.now() - start)
              if (mediaTime >= 7.5) { clearTimeout(timer); resolve(true); return }
            }
            id = el.requestVideoFrameCallback(frame)
          }
          id = el.requestVideoFrameCallback(frame)
        })
        return { reached, stalls, first720FrameMs, elapsedMs: Math.round(performance.now() - start),
          height: el.videoHeight, time: el.currentTime, readyState: el.readyState, mediaError: el.error?.code ?? null }
      } finally { el.removeEventListener('waiting', waiting) }
    })
    console.log('Throttled 720p playback', JSON.stringify(metrics))
    assert.equal(metrics.mediaError, null)
    assert.ok(metrics.reached, 'play through the first four-second boundary at 2.25 Mbps')
  } finally {
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 })
    await cdp.detach()
    await page.keyboard.press('Escape')
    const close = page.locator('dialog[open]').getByRole('button', { name: 'Close preview' })
    if (await close.isVisible()) await close.click()
  }
}, 90_000)

test('private thumbnail positions persist, a selected frame replaces both derivatives, and restore reverses it', async () => {
  const page = state.page
  const settings = file => `/files/${file.id}/thumbnail-settings`
  const read = file => json(settings(file), state.owner)
  const auth = { Authorization: `Bearer ${state.owner}` }
  const thumb = (file, version) => get(`${api}/files/${file.id}/thumbnail?v=${version}`, auth)
  const imageTile = page.getByRole('button', { name: 'Preview photo: media-e2e.png' })
  const videoTile = page.getByRole('button', { name: 'Preview video: media-e2e.mp4' })
  const editor = page.locator('dialog.media-viewer[open] .thumbnail-editor')
  const save = editor.getByRole('button', { name: 'Save position' })
  const closePreview = () => page.getByRole('button', { name: 'Close preview', exact: true }).click()
  await deny(api + settings(state.video), 'anonymous thumbnail settings')
  await deny(api + settings(state.video), 'other owner thumbnail settings', { Authorization: `Bearer ${state.other}` })
  await json(settings(state.image), state.owner, 'PUT', { x: -1, y: .5 }, 400)
  await json(settings(state.image), state.owner, 'PUT', { x: .5, y: .5, timestampMs: 0 }, 400)
  await page.goto(origin + '/gallery')
  await imageTile.click()
  const settingsGate = Promise.withResolvers()
  await page.route('**/thumbnail-settings', async route => {
    await settingsGate.promise
    await route.continue()
  }, { times: 1 })
  await page.getByRole('button', { name: 'Reposition thumbnail' }).click()
  await editor.locator('.thumbnail-editor-skeleton').waitFor()
  const drawer = await editor.locator('.media-details').elementHandle()
  settingsGate.resolve()
  await editor.locator('.thumbnail-editor-frame').waitFor()
  assert.ok(await drawer.evaluate(el => el.isConnected && !el.querySelector('.skeleton-bone')), 'loading must not remount the drawer')
  assert.equal(await page.locator('dialog[open] dialog').count(), 0)
  const art = editor.locator('.thumbnail-editor-art')
  const panel = editor.locator('.media-details')
  const desktop = page.viewportSize()
  const imageBox = await art.boundingBox()
  assert.ok(imageBox.width > 400 && imageBox.x + imageBox.width <= (await panel.boundingBox()).x + 1,
    'desktop editor should use the full image area beside File details')
  await page.setViewportSize({ width: 375, height: 740 })
  await page.waitForFunction(() => {
    const image = document.querySelector('.thumbnail-editor-art').getBoundingClientRect()
    const sidebar = document.querySelector('.thumbnail-editor-aside').getBoundingClientRect()
    return image.width > 300 && image.bottom <= sidebar.top + 1 && sidebar.bottom <= innerHeight + 1
  }, undefined, { timeout: 5000 })
  await page.setViewportSize(desktop)
  await page.keyboard.press('Escape')
  await editor.waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: 'Reposition thumbnail' }).click()
  await editor.locator('.thumbnail-editor-frame').waitFor()
  await editor.getByRole('slider', { name: 'Horizontal thumbnail crop position' }).press('Shift+ArrowRight')
  await save.click()
  await editor.waitFor({ state: 'hidden' })
  const moved = await read(state.image)
  assert.equal(moved.x, .6)
  assert.equal(moved.thumbnailVersion, state.image.thumbnailVersion, 'position-only edits reuse bytes')
  await closePreview()
  const position = () => imageTile.locator('.private-thumbnail img').evaluate(img => getComputedStyle(img).objectPosition)
  await waitFor(async () => await position() === '60% 50%', 'immediate position update', 5000)
  await page.reload()
  await waitFor(async () => await position() === '60% 50%', 'saved position after reload', 5000)

  const original = await read(state.video)
  const cover = videoTile.locator('.private-thumbnail[data-ready=true] img')
  const originalSrc = await cover.getAttribute('src')
  const before = await manifest(state.videoPrivate, 'poster')
  await videoTile.click()
  const video = page.locator('dialog video')
  await video.evaluate(async el => {
    el.pause()
    if (el.readyState < 1) await new Promise(resolve => el.addEventListener('loadedmetadata', resolve, { once: true }))
    await new Promise(resolve => {
      el.addEventListener('seeked', resolve, { once: true })
      el.currentTime = 2
    })
  })
  await video.click({ button: 'right', position: { x: 70, y: 70 }, force: true })
  await page.getByRole('menuitem', { name: 'Use this frame as thumbnail' }).click()
  await editor.locator('.thumbnail-editor-frame').waitFor()
  assert.ok(await video.evaluate(el => el.paused), 'the chosen frame must stay paused')
  await page.keyboard.press('Escape')
  const capture = page.getByRole('button', { name: 'Use current frame as thumbnail' })
  await video.evaluate(el => el.play())
  await capture.click()
  await editor.locator('.thumbnail-editor-frame').waitFor()
  assert.ok(await video.evaluate(el => el.paused), 'toolbar capture pauses playback')
  assert.match(await editor.innerText(), /New (?:video )?frame at/)
  await page.keyboard.press('Escape')
  await video.evaluate(el => new Promise(resolve => {
    el.addEventListener('seeked', resolve, { once: true })
    el.currentTime = 2
  }))
  await capture.click()
  await editor.locator('.thumbnail-editor-frame').waitFor()
  assert.ok(await video.evaluate(el => el.paused), 'paused capture must not resume playback')
  await editor.locator('.thumbnail-editor-art').press('Home')
  await save.click()
  await editor.waitFor({ state: 'hidden' })
  await closePreview()
  const chosen = await waitFor(async () => {
    const value = await read(state.video)
    assert.notEqual(value.status, 'failed', 'frame worker failed')
    return value.status === 'ready' && value.timestampMs !== null && value
  }, 'manual frame')
  assert.ok(Math.abs(chosen.timestampMs - 2000) < 100, 'timestamp should match the paused frame')
  assert.notEqual(chosen.thumbnailVersion, original.thumbnailVersion)
  assert.equal((await thumb(state.video, original.thumbnailVersion)).status, 409)
  const active = await thumb(state.video, chosen.thumbnailVersion)
  assert.equal(active.status, 200)
  assert.ok(isWebp(Buffer.from(await active.arrayBuffer())))
  const manual = await manifest(state.videoPrivate, 'poster')
  assert.notEqual(manual.url, before.url)
  assert.ok(isWebp(await bytes(manual.url, ['image/webp'], 'manual poster')))
  await waitFor(async () => (await cover.getAttribute('src')) !== originalSrc, 'updated gallery thumbnail', 20_000)
  await videoTile.click()
  await video.hover({ force: true })
  await waitFor(async () => (await video.getAttribute('poster'))?.endsWith(manual.value.poster), 'manual poster on reopen', 10_000)
  await page.locator('.folio-video-actions [aria-label=Settings]').click()
  await page.getByRole('button', { name: 'Restore automatic thumbnail' }).click()
  await page.getByRole('button', { name: 'Restore', exact: true }).click()
  await waitFor(async () => (await read(state.video)).thumbnailVersion === original.thumbnailVersion, 'restored automatic version')
  assert.equal((await read(state.video)).timestampMs, null)
  assert.equal((await thumb(state.video, chosen.thumbnailVersion)).status, 409)
  await closePreview()
}, 220_000)

test('scheduled private renewal restores the paused HLS position with a new capability', async () => {
  const page = state.page
  await page.goto(origin + '/gallery')
  // Trigger only the renewal timer early; do not fake media time, JWT expiry,
  // provider traffic or the browser's native playback events.
  await page.evaluate(() => {
    const schedule = window.setTimeout.bind(window)
    window.setTimeout = (fn, ms, ...args) => {
      if (ms === 9 * 60_000) window.renewNow = () => fn(...args)
      return schedule(fn, ms, ...args)
    }
  })
  await page.getByRole('button', { name: 'Preview video: media-e2e.mp4' }).click()
  await verifyVideo(page, 'dialog video', 'renewable HLS')
  const pausedAt = await page.locator('dialog video').evaluate(video => {
    video.pause(); window.beforeRenewal = video; return video.currentTime
  })
  const renewed = page.waitForResponse(response => response.url().endsWith('/preview-token') && response.status() === 201)
  await page.evaluate(() => window.renewNow())
  await renewed
  await page.waitForFunction(time => {
    const video = document.querySelector('dialog video')
    return video && video !== window.beforeRenewal && video.paused && !video.seeking &&
      video.readyState >= 2 && Math.abs(video.currentTime - time) < 0.5
  }, pausedAt, { timeout: 30_000 })
  await page.keyboard.press('Escape')
}, 90_000)

test('revoking an image share denies the original, manifest and already-discovered rendition', async () => {
  const image = await manifest(state.imageShare.preview, 'image')
  await json(`/files/${state.image.id}/share`, state.owner, 'DELETE')
  for (const url of [state.imageShare.preview, state.imageShare.preview + '/media.json', image.url]) await deny(url, 'revoked image resource')
}, 220_000)

test('an expired video share denies its original, manifest, playlists, init, segments and poster', async () => {
  const hls = await inspectHls(state.videoShare.preview)
  const [result] = await state.db.execute('UPDATE file_shares SET expires_at = UTC_TIMESTAMP(3) - INTERVAL 1 MINUTE WHERE id = ?', [state.videoShare.id])
  assert.equal(result.affectedRows, 1, 'expire only the fixture share')
  for (const url of hls.resources) await deny(url, 'expired share resource')
}, 240_000)

test('revoking a new video share also denies previously discovered HLS children', async () => {
  const fresh = await share(state.video.id)
  const hls = await inspectHls(fresh.preview)
  await json(`/files/${state.video.id}/share`, state.owner, 'DELETE')
  for (const url of hls.resources) await deny(url, 'revoked share resource')
}, 240_000)

test('expired private capabilities fail, an owner can renew, and deleting the file revokes every child', async () => {
  // The isolated fixture currently uses HS256 preview JWTs. Re-signing the
  // same claims with the known *test-only* secret lets us exercise a genuinely
  // expired, correctly signed token without changing the host clock or waiting
  // ten minutes. A future-dated control proves the signature is valid.
  const live = new URL(state.videoPrivate)
  const token = live.pathname.split('/').pop()
  const [header, payload] = token.split('.')
  assert.equal(JSON.parse(Buffer.from(header, 'base64url')).alg, 'HS256', 'update expiry fixture if the preview token format changes')
  const claims = JSON.parse(Buffer.from(payload, 'base64url'))
  const key = createHmac('sha256', fixtureSecret).update('9drive:preview:v1').digest()
  function withExpiry(exp) {
    const body = Buffer.from(JSON.stringify({ ...claims, exp })).toString('base64url')
    const unsigned = `${header}.${body}`
    const signed = unsigned + '.' + createHmac('sha256', key).update(unsigned).digest('base64url')
    const url = new URL(live)
    url.pathname = live.pathname.slice(0, live.pathname.lastIndexOf('/') + 1) + signed
    return url.href
  }
  const good = withExpiry(Math.floor(Date.now() / 1000) + 120)
  const expired = withExpiry(Math.floor(Date.now() / 1000) - 120)
  const hls = await inspectHls(good)
  for (const url of hls.resources) await deny(url.replace(good, expired), 'expired private resource')
  const renewed = await previewUrl(state.video.id)
  const renewedHls = await inspectHls(renewed)
  await json(`/files/${state.video.id}`, state.owner, 'DELETE')
  for (const url of renewedHls.resources) await deny(url, 'deleted-file private resource')
  const response = await fetch(`${api}/files/${state.video.id}/preview-token`, { method: 'POST', headers: { Authorization: `Bearer ${state.owner}` } })
  assert.ok([403, 404, 410].includes(response.status), 'deleted file must not renew')
}, 240_000)
