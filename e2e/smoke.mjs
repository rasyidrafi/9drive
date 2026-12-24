import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright-core'

// Test-only Compose service names. There is deliberately no configurable base URL.
const origin = 'http://frontend'
const bucket = 'e2e-' + randomUUID()
const password = process.env.FIXTURE_PASSWORD || randomUUID()
const email = 'owner@example.invalid'
const register = address => request('/auth/register', null, 'POST', { email: address, name: 'Test', password }, 201)
async function request(path, token, method = 'GET', data, status = 200) {
  const response = await fetch(`${origin}/api${path}`, {
    method, headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(data && { 'Content-Type': 'application/json' }) },
    body: data ? JSON.stringify(data) : undefined,
  })
  assert.equal(response.status, status, `${method} ${path.split('/')[1]}: HTTP ${response.status}`)
  return status === 204 ? null : response.json()
}
assert.equal((await fetch(`http://s3:5000/${bucket}`, { method: 'PUT' })).ok, true)
const { accessToken: owner } = await register(email)
const { accessToken: other } = await register(`${randomUUID()}@example.invalid`)
await request('/connected-accounts/s3', owner, 'POST', {
  name: 'Isolated fixture', endpoint: 'http://s3:5000', bucket, region: 'us-east-1',
  forcePathStyle: true, accessKeyId: 'test', secretAccessKey: 'test',
}, 201)
await request('/system/health', other, 'GET', null, 403)
await request('/system/ai/workers', other, 'GET', null, 403)
const report = await request('/system/health', owner)
assert.equal(report.database, 'ok')
assert.equal(report.storage.connected, 1)
console.log('OK: fresh MySQL migrations, two accounts, S3 connection and admin health')

const { sessionId } = await request('/uploads/resumable/init', owner, 'POST', {
  fileName: 'discard.bin', mimeType: 'application/octet-stream', sizeBytes: String(17 * 1024 ** 2),
}, 201)
const statusPath = `/uploads/resumable/status/${sessionId}`
const cancelPath = `/uploads/resumable/${sessionId}`
assert.deepEqual(await request(statusPath, other), { status: 'failed', offset: '0' })
await request(cancelPath, other, 'DELETE', null, 204)
assert.equal(Number((await request(statusPath, owner)).offset), 0)
await request(cancelPath, owner, 'DELETE', null, 204)
await request(cancelPath, owner, 'DELETE', null, 204)
assert.deepEqual(await request(statusPath, owner), { status: 'failed', offset: '0' })
console.log('OK: owner-only multipart progress and idempotent cancellation')

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium', headless: true,
  args: [`--unsafely-treat-insecure-origin-as-secure=${origin}`], // local fixture only: Web Crypto for resume
})
try {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  await page.goto(origin + '/login')
  await page.getByLabel('Email', { exact: true }).fill(email)
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForURL('**/all-files')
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
  const ranges = []
  await page.route('**/uploads/resumable/chunk/*', async route => {
    ranges.push(route.request().headers()['content-range'])
    if (ranges.length === 2) return route.abort('connectionreset')
    await route.continue()
  })
  await upload('resume.bin', 'application/octet-stream', bytes)
  await page.getByRole('button', { name: 'Retry resume.bin', exact: true }).waitFor()
  assert.equal(ranges.length, 2)
  await page.reload()
  await upload('resume.bin', 'application/octet-stream', bytes)
  await page.getByRole('button', { name: 'Open resume.bin menu' }).waitFor()
  assert.deepEqual(ranges.map(range => Number(range.match(/^bytes (\d+)/)[1])), [0, 8*mib, 8*mib, 16*mib])
  const { files } = await request('/files', owner)
  assert.equal(files.length, 1)
  const result = await fetch(`${origin}/api/files/${files[0].id}/download`, { headers: { Authorization: `Bearer ${owner}` } })
  assert.equal(result.status, 200)
  assert.ok(bytes.equals(Buffer.from(await result.arrayBuffer())))
  console.log('OK: browser login, interrupted S3 multipart, resume after reload, byte-identical download')

  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 500; canvas.height = 320
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#204f3b'; ctx.fillRect(0,0,500,320)
    return canvas.toDataURL().split(',')[1]
  })
  await upload('sample.png', 'image/png', Buffer.from(png, 'base64'))
  await page.getByRole('button', { name: 'Open sample.png menu' }).waitFor()
  await page.goto(origin + '/gallery')
  const photo = page.getByRole('button', { name: 'Preview photo: sample.png' })
  await photo.locator('img').waitFor()
  await photo.click()
  await page.getByRole('dialog').locator('img').waitFor()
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
  await page.goto(origin + '/settings')
  await page.getByRole('heading', { name: 'Machine learning' }).waitFor()
  await page.getByRole('button', { name: 'Register worker' }).click()
  const registration = page.getByRole('dialog', { name: 'Register worker' })
  await registration.getByLabel('Worker name').fill('Browser fixture')
  await registration.getByLabel('Model ID').fill('fixture/ui')
  await registration.getByLabel('Model revision').fill('test-1')
  await registration.getByRole('button', { name: 'Register worker' }).click()
  const tokenDialog = page.getByRole('dialog', { name: 'One-time enrollment token' })
  await tokenDialog.getByRole('button', { name: 'Reveal token' }).click()
  const enrollmentToken = await tokenDialog.getByLabel('Enrollment token').inputValue()
  assert.ok(enrollmentToken.length > 32)
  await tokenDialog.getByRole('button', { name: 'Done' }).click()
  await page.getByText('Browser fixture', { exact: false }).first().waitFor()
  assert.equal(await page.getByLabel('Enrollment token').count(), 0)
  assert.equal((await request('/system/ai/jobs', owner)).jobs.length, 0)
  const { workerId } = await request('/worker/v1/register', null, 'POST', {
    enrollmentToken, protocolVersion: 1, capabilities: ['image.classification'], modelId: 'fixture/ui', modelRevision: 'test-1',
  }, 201)
  await page.getByRole('button', { name: 'Refresh workers' }).click()
  const profile = page.getByLabel('Worker profile')
  await profile.selectOption(workerId)
  await page.getByRole('button', { name: 'Try one image' }).click()
  const trial = page.getByRole('dialog', { name: 'Try one image' })
  await trial.getByLabel('Recent Gallery image').selectOption(fileIds[0])
  await trial.getByRole('button', { name: 'Queue one preview' }).click()
  await trial.getByText(/One image queued/).waitFor()
  await trial.getByRole('button', { name: 'Done' }).click()
  assert.equal((await request(`/system/ai/jobs?workerId=${workerId}`, owner)).counts.queued, 1)
  console.log('OK: admin enrollment does not auto-index; UI queues a single image after explicit selection')
  assert.deepEqual(errors, [])
  console.log('OK: browser Gallery, thumbnail, preview, albums, favorites, account isolation and Trash')
} finally {
  await browser.close()
}
