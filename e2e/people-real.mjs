import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright-core'

// Functional evidence only. Two copies of a single permitted fixture are not
// independent subjects and cannot establish a biometric decision threshold.
const origin = 'http://frontend'
const email = 'owner@example.invalid'
const password = process.env.FIXTURE_PASSWORD
const base = `${origin}/api`
const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email, password }) })
assert.equal(login.status, 200)
const { accessToken } = await login.json()
async function call(path, body) {
  const response = await fetch(`${base}/system/ai/people${path}`, { headers: { Authorization: `Bearer ${accessToken}`,
    'Content-Type': 'application/json' }, method: body ? 'PUT' : 'GET', body: body && JSON.stringify(body) })
  assert.equal(response.status, 200)
  return response.json()
}
async function waitFor(count) {
  for (let n = 0; n < 60; n++) {
    const { items } = await call('/faces?view=unassigned')
    if (items.length === count) return items
    await delay(500)
  }
  assert.fail('real unassigned observations did not settle')
}
if (process.argv[2] === 'enable') {
  const status = await call('/status')
  assert.ok(status.indexing && !status.enabled && !status.calibrated)
  await call('/policy', { revision: status.revision, enabled: true })
  await waitFor(1)
  console.log('OK: existing real SFace result available for manual review without automatic calibration')
} else {
  const faces = await waitFor(2)
  assert.equal(new Set(faces.map(item => item.fileId)).size, 2)
  assert.equal((await call('/people')).total, 0)
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true,
    args: [`--unsafely-treat-insecure-origin-as-secure=${origin}`] })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    const errors = []
    page.on('pageerror', error => errors.push(error.name))
    page.setDefaultTimeout(10000)
    const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
    await page.goto(origin + '/login')
    await page.getByLabel('Email', { exact: true }).fill(email)
    await page.getByLabel('Password', { exact: true }).fill(password)
    await button('Login').click()
    await page.waitForURL('**/all-files')
    await page.goto(origin + '/people')
    await button('Unassigned').click()
    await page.locator('[data-face] img').first().waitFor()
    await page.getByRole('checkbox').first().check()
    await page.getByRole('checkbox').nth(1).check()
    await button('Create person').click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('textbox').fill('Fixture group')
    await dialog.getByRole('button', { name: 'Create person' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.reload()
    const nameSearch = page.getByRole('searchbox', { name: 'Search people by name' })
    const searching = page.waitForResponse(r => r.url().includes('/system/ai/people/people/search') && r.request().method() === 'POST')
    await nameSearch.fill('Fixture')
    const response = await searching
    assert.ok(response.ok() && !response.url().includes('Fixture'))
    await button(/View Fixture group: 2 photos/).click()
    await button(/^View photo/).first().click()
    await button('Close photo').click()
    await page.setViewportSize({ width: 390, height: 844 })
    await button('Rename').click()
    await dialog.getByRole('textbox').fill('Revised fixture')
    await dialog.getByRole('textbox').press('Enter')
    await page.getByRole('heading', { name: 'Revised fixture' }).waitFor()
    await button('Undo').click()
    await page.getByRole('heading', { name: 'Fixture group' }).waitFor()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    assert.deepEqual(errors, [])
    console.log('OK: real new and old faces, authenticated crops, desktop bulk creation and viewer, mobile rename and undo')
  } finally { await browser.close() }
}
