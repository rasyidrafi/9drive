import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'
import { checkThumbnailDelivery } from './thumbnail-delivery.mjs'
import { downloadDirect } from './direct-storage.mjs'

// Test-only Compose service names. There is deliberately no configurable base URL.
const origin = 'http://frontend'
const bucket = 'e2e-' + randomUUID()
const password = process.env.FIXTURE_PASSWORD || randomUUID()
const email = 'owner@example.invalid'
const register = address => request('/auth/register', null, 'POST', { email: address, name: 'Test', password }, 201)
async function request(path, token, method = 'GET', data, status = 200) {
  const response = await fetch(`${origin}/api${path}`, {
    method, headers: { ...(path.startsWith('/worker/v2/ai/') && { 'X-AI-Schema-Version': '4' }), ...(token && { Authorization: `Bearer ${token}` }), ...(data && { 'Content-Type': 'application/json' }) },
    body: data ? JSON.stringify(data) : undefined,
  })
  assert.equal(response.status, status, `${method} ${path.split('/')[1]}: HTTP ${response.status}`)
  return status === 204 ? null : response.json()
}
assert.equal((await fetch(`https://s3:5000/${bucket}`, { method: 'PUT' })).ok, true)
const preflight = await fetch(`https://s3:5000/${bucket}/cors-probe`, {
  method: 'OPTIONS',
  headers: { Origin: origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'content-type,x-amz-checksum-sha256' },
})
assert.ok(preflight.ok, 'storage preflight must succeed')
assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
assert.ok(preflight.headers.get('access-control-allow-methods')?.includes('PUT'))
const { accessToken: owner } = await register(email)
const { accessToken: other } = await register(`${randomUUID()}@example.invalid`)
await request('/connected-accounts/s3', owner, 'POST', {
  name: 'Isolated fixture', endpoint: 'https://s3:5000', bucket, region: 'us-east-1',
  forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test',
}, 201)
await request('/system/health', other, 'GET', null, 403)
await request('/system/media/overview', other, 'GET', null, 403)
const ai = process.env.AI_ENABLED === 'true'
const discovery = await request('/worker/v2/tasks', null)
assert.equal(discovery.protocolVersion, 2)
assert.equal(discovery.namespaces.ai.available, ai)
assert.equal(discovery.namespaces.ai.aiSchemaVersion, 4)
if (ai) {
  await request('/system/ai/workers', other, 'GET', null, 403)
  await request('/system/ai/profiles', other, 'GET', null, 403)
  if (!process.env.AI_QDRANT_URL) {
    const response = await fetch(`${origin}/api/system/ai/vector/status`, {
      headers: { Authorization: `Bearer ${owner}` },
    })
    assert.equal(response.status, 404)
  }
}
else {
  for (const path of ['/system/ai/workers', '/system/ai/profiles', '/worker/v2/ai/register']) {
    const response = await fetch(`${origin}/api${path}`, {
      method: path.includes('register') ? 'POST' : 'GET', headers: { Authorization: `Bearer ${owner}` },
    })
    assert.equal(response.status, 404)
  }
}
const report = await request('/system/health', owner)
assert.equal(report.database, 'ok')
assert.equal(report.storage.connected, 1)
console.log('OK: fresh MySQL migrations, two accounts, S3 connection and admin health')

const { sessionId } = await request('/uploads/resumable/init', owner, 'POST', {
  sha256: createHash('sha256').update(Buffer.alloc(17 * 1024 ** 2)).digest('hex'),
  fileName: 'discard.bin', mimeType: 'application/octet-stream', sizeBytes: String(17 * 1024 ** 2),
}, 201)
const statusPath = `/uploads/resumable/status/${sessionId}`
const cancelPath = `/uploads/resumable/${sessionId}`
const notFound = { code: 'NOT_FOUND', message: 'Resource not found.' }
assert.deepEqual(await request(statusPath, other, 'GET', null, 404), notFound)
assert.deepEqual(await request(cancelPath, other, 'DELETE'), { status: 'canceled' })
assert.equal(Number((await request(statusPath, owner)).offset), 0)
assert.deepEqual(await request(cancelPath, owner, 'DELETE'), { status: 'canceled' })
assert.deepEqual(await request(cancelPath, owner, 'DELETE'), { status: 'canceled' })
assert.deepEqual(await request(statusPath, owner, 'GET', null, 404), notFound)
console.log('OK: owner-only multipart progress and idempotent cancellation')

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium', headless: true,
  args: [
    '--renderer-process-limit=1', '--num-raster-threads=1', '--disable-gpu',
    `--unsafely-treat-insecure-origin-as-secure=${origin}`, // fixture only: Web Locks for cross-tab resume
  ],
})
try {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  let workerRequests = 0
  page.on('request', req => {
    if (/\/api\/(system\/ai|worker\/v2\/ai)(\/|$)/.test(new URL(req.url()).pathname)) workerRequests++
  })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  page.on('console', message => { if (message.text().includes('THUMB-FAIL')) console.log('PAGE-THUMB:', message.text()) })
  await page.goto(origin + '/login')
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForURL('**/all-files')
  const { checkProcessingWorkers } = await import('./processing-workers.mjs')
  await checkProcessingWorkers(page, request, owner, other, ai)
  await page.goto(origin + '/all-files')
  async function upload(name, mimeType, buffer) {
    await page.getByRole('button', { name: 'Upload', exact: true }).click()
    const form = page.getByRole('dialog', { name: 'Upload files' })
    await form.locator('input[type=file]').setInputFiles({ name, mimeType, buffer })
    await form.getByRole('button', { name: 'Upload', exact: true }).click()
  }
  // Lose part two, reload the app, reselect the original and verify we do
  // not resend part one. Different bytes per part detect assembly mistakes.
  const mib = 1024 * 1024
  const bytes = Buffer.concat([Buffer.alloc(8*mib, 17), Buffer.alloc(8*mib, 31), Buffer.alloc(mib, 42)])
  const parts = []
  let offline = true
  const storageRoute = url => url.origin === 'https://s3:5000' && url.searchParams.has('X-Amz-Signature')
  await page.route(storageRoute, async route => {
    if (route.request().method() !== 'PUT') return route.continue()
    const headers = await route.request().allHeaders()
    assert.ok(!headers.authorization && !headers.cookie)
    parts.push(Number(new URL(route.request().url()).searchParams.get('partNumber')))
    if (offline && parts.at(-1) === 2) return route.abort('connectionreset')
    await route.continue()
  })
  await upload('resume.bin', 'application/octet-stream', bytes)
  await page.getByRole('button', { name: 'Retry resume.bin', exact: true }).waitFor()
  // The initial PUT and three automatic retries all lose part two.
  assert.equal(parts.length, 5)
  offline = false
  await page.reload()
  await upload('resume.bin', 'application/octet-stream', bytes)
  await page.getByRole('button', { name: 'Open resume.bin menu' }).waitFor()
  assert.deepEqual(parts, [1, 2, 2, 2, 2, 2, 3])
  const { files } = await request('/files', owner)
  assert.equal(files.length, 1)
  // WHY: Upload verification finishes asynchronously in a worker; download
  // conflicts until it clears, so poll like the duplicates lookup below.
  {
    const seen = []
    const deadline = Date.now() + 60_000
    for (;;) {
      const probe = await fetch(`${origin}/api/files/${files[0].id}/download`, {
        headers: { Authorization: `Bearer ${owner}` }, redirect: 'manual',
      })
      seen.push(probe.status)
      await probe.arrayBuffer()
      if (probe.status === 302) break
      assert.ok(Date.now() < deadline, `download never became ready: ${seen.join(',')}`)
      await new Promise(resolve => setTimeout(resolve, 500))
    }
  }
  const result = await downloadDirect(`${origin}/api/files/${files[0].id}/download`, owner)
  assert.equal(result.status, 200)
  assert.ok(bytes.equals(Buffer.from(await result.arrayBuffer())))
  console.log('OK: browser login, interrupted S3 multipart, resume after reload, byte-identical download')

  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const lookup = token => request('/uploads/duplicates', token, 'POST', { files: [{ sha256 }] })
  await page.waitForFunction(async ({ origin, owner, sha256 }) => {
    const response = await fetch(`${origin}/api/uploads/duplicates`, {
      method: 'POST', headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ files: [{ sha256 }] }),
    })
    return (await response.json()).matches[0]?.kind === 'original'
  }, { origin, owner, sha256 }, { polling: 500 })
  assert.deepEqual((await lookup(other)).matches, [])
  assert.equal((await lookup(owner)).matches[0].fileId, files[0].id)
  await upload('renamed.bin', 'application/octet-stream', bytes)
  await page.getByRole('button', { name: 'Finish without uploading' }).click()
  assert.equal(parts.length, 7)
  // Chromium disables the HTTP cache while request interception is active.
  await page.unroute(storageRoute)
  console.log('OK: server-verified matching after rename, private to owner, no duplicate PUT')

  const { folder } = await request('/folders', owner, 'POST', { name: 'Archive' }, 201)
  const path = `/files/${files[0].id}`
  const { file } = await request(path, owner, 'PATCH', { folderId: folder.id, name: 'archived.bin' })
  assert.equal(file.folder.id, folder.id)
  const { url } = await request(`${path}/share`, owner, 'POST', null, 201)
  const publicPath = new URL(url).pathname
  assert.equal((await request(publicPath)).file.name, 'archived.bin')
  await request(`${path}/share`, owner, 'DELETE')
  await request(publicPath, null, 'GET', null, 404)
  console.log('OK: folder creation, file move and rename, public share and revocation')

  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 500; canvas.height = 320
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#204f3b'; ctx.fillRect(0,0,500,320)
    return canvas.toDataURL().split(',')[1]
  })
  await page.getByRole('button', { name: 'Upload', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Upload files' })
  await picker.locator('input[type=file]').setInputFiles(['sample.png', 'renamed.png'].map(name => ({
    name, mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
  })))
  await picker.getByRole('button', { name: 'Upload 2 files' }).click()
  const review = page.getByRole('dialog', { name: 'Review upload matches' })
  assert.equal(await review.getByRole('checkbox', { name: 'Upload anyway: renamed.png' }).isChecked(), false)
  await review.getByRole('button', { name: 'Upload 1 file' }).click()
  await page.getByRole('button', { name: 'Open sample.png menu' }).waitFor()
  await page.goto(origin + '/gallery')
  const photo = page.getByRole('button', { name: 'Preview photo: sample.png' })
  await photo.locator('.private-thumbnail[data-ready="true"] img').waitFor({ timeout: 60_000 })
  const overview = await request('/system/media/overview', owner)
  assert.ok(overview.jobs.some(j => j.task === 'image.thumbnail' && j.status === 'completed' && j.workerId && j.workerId !== 'builtin'),
    'thumbnail must be produced by a registered external worker')
  assert.ok(overview.outputBytes > 0)
  await photo.click()
  await page.getByRole('dialog').locator('.media-stage[data-ready=true] img').waitFor({ timeout: 60_000 })
  await page.keyboard.press('Escape')
  const gallery = await request('/gallery', owner)
  assert.equal((await request('/gallery?q=sample', owner)).files.length, 1)
  assert.equal((await request('/gallery?q=%25', owner)).files.length, 0)
  const fileIds = gallery.files.map(file => file.id)
  assert.equal(fileIds.length, 1)
  const { album } = await request('/library/albums', owner, 'POST', { name: 'Test' }, 201)
  await request(`/library/albums/${album.id}/files`, owner, 'PATCH', { fileIds, action: 'add' })
  await request('/library/stars', owner, 'PATCH', { fileIds, starred: true })
  assert.equal((await request(`/gallery?albumId=${album.id}&starred=1`, owner)).files.length, 1)
  assert.equal((await request(`/gallery?albumId=${album.id}`, other)).files.length, 0)
  assert.equal((await request('/files/batch', owner, 'DELETE', {fileIds})).deleted, 1)
  assert.equal((await request('/gallery', owner)).files.length, 0)
  assert.equal((await request('/files/batch/restore', owner, 'POST', {fileIds})).restored, 1)
  await checkThumbnailDelivery({ page, origin, owner, other, file: gallery.files[0] })
  await page.goto(origin + '/settings')
  await page.getByRole('heading', { name: 'Administration', exact: true }).waitFor()
  await page.getByRole('link', { name: 'Workers', exact: true }).click()
  await page.getByRole('navigation', { name: 'Worker types' }).getByRole('link', { name: 'Thumbnails', exact: true }).click()
  await page.getByText('Thumbnail routing', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Processing', exact: true }).click()
  await page.getByRole('switch', { name: 'Image thumbnails' }).waitFor()
  console.log('OK: external thumbnail published, decoded and visible in media settings')
  if (ai) {
    const { checkWorkerSettings } = await import('./worker-settings.mjs')
    await checkWorkerSettings(page, request, owner, fileIds)
  } else {
    assert.equal(await page.getByRole('heading', { name: 'Machine learning' }).count(), 0)
    assert.equal(workerRequests, 0)
    // Two 1x1 GIF frames: 300ms black, 700ms red. Check the actual poster
    // displayed after S3 upload, worker publication and authenticated fetch.
    const gif = Buffer.from('R0lGODlhAQABAIAAAExpcQAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFHgAAACwAAAAAAQABAAACAkwBACH5BAVGAAAALAAAAAABAAEAgExpcf8AAAICTAEAOw==', 'base64')
    await page.goto(origin + '/all-files')
    await upload('animated.gif', 'image/gif', gif)
    await page.getByRole('button', { name: 'Open animated.gif menu' }).waitFor()
    await page.goto(origin + '/gallery')
    const poster = page.getByRole('button', { name: 'Preview photo: animated.gif' }).locator('.private-thumbnail[data-ready="true"] img')
    // WHY: Worker-produced posters are asynchronous; readiness can exceed the
    // default 15s wait under load.
    await poster.waitFor({ timeout: 60_000 })
    const red = await poster.evaluate(async img => {
      await img.decode()
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.drawImage(img, 0, 0)
      return ctx.getImageData(0, 0, 1, 1).data[0]
    })
    assert.ok(red > 200, 'worker poster should show the later red frame')
    console.log('OK: animated GIF delivered as a static poster beyond its black opening')
  }
  if (!ai) {
    const { checkCompression } = await import('./compression.mjs')
    await checkCompression({ origin, page, upload, owner, other, request })
  }
  assert.deepEqual(errors, [])
  console.log('OK: browser Gallery, thumbnail, preview, albums, favorites, account isolation and Trash')
} finally {
  await browser.close()
}
