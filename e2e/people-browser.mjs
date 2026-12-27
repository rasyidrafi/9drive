import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'
import { readCatalog } from './ai-fixture.mjs'
import { faceGrant, faceGrantS } from './face-fixture.mjs'

// Disposable Compose fixture; do not point this mutation test at a real library.
const origin = 'http://frontend'
const identityName = 'Synthetic overlap identity'
const password = process.env.FIXTURE_PASSWORD
assert.ok(password, 'FIXTURE_PASSWORD is required')

const profileLabel = profile => `${profile.label} · ${profile.modelRevision}`
const responseFor = (page, path, method = 'GET') => page.waitForResponse(response =>
  new URL(response.url()).pathname === `/api/system/ai${path}` && response.request().method() === method)
const personCard = (page, title, count) => page.getByRole('button', { name: `View ${title}: ${count} files`, exact: true })
const namedCards = page => page.getByRole('button', { name: /^View Synthetic overlap identity:/ })
const album = page => page.getByRole('region', { name: identityName, exact: true })

async function readJson(response, step) {
  assert.equal(response.status(), 200, step)
  return response.json()
}

async function signIn(page) {
  await page.goto(`${origin}/login`)
  await page.getByLabel('Email', { exact: true }).fill('owner@example.invalid')
  await page.getByLabel('Password', { exact: true }).fill(password)
  await page.getByRole('button', { name: 'Login', exact: true }).click()
  await page.waitForURL('**/all-files')
}

async function waitForFixtureSearch(page, profileId = null) {
  const response = await page.waitForResponse(candidate => {
    const url = new URL(candidate.url())
    const request = candidate.request()
    return url.pathname === '/api/system/ai/people/people/search' && request.method() === 'POST' &&
      request.postDataJSON().q === identityName && url.searchParams.get('profileId') === profileId &&
      url.searchParams.get('mode') === (profileId === null ? 'unified' : 'byProfile')
  })
  assert.equal(response.status(), 200, 'People search response for the selected scope')
}

async function searchFixture(page, total) {
  const query = page.getByRole('searchbox', { name: 'Search people by name' })
  if (await query.inputValue() !== identityName) {
    await Promise.all([waitForFixtureSearch(page), query.fill(identityName)])
  }
  await page.getByText(`1 album shown matching “${identityName}”`, { exact: true }).waitFor({ state: 'attached' })
  const card = personCard(page, identityName, total)
  await card.waitFor()
  assert.equal(await namedCards(page).count(), 1, 'exactly one matching card in the selected scope')
  return card
}

async function openIdentity(page) {
  const card = await searchFixture(page, 4)
  const key = await card.getAttribute('data-person-card')
  assert.match(key, /^identity:[0-9a-f-]+$/i, 'unified result is an identity, not a local group')
  const identityId = key.slice('identity:'.length)
  await card.click()
  await album(page).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('identityId'), identityId)
  return identityId
}

async function verifyAlbum(page, profiles) {
  const photos = album(page).getByRole('button', { name: /^View photo.* with \d+ face observations?$/ })
  assert.equal(await photos.count(), 4, 'unified album shows four photo cards')
  const fileIds = await photos.evaluateAll(cards => cards.map(card => card.dataset.photo))
  assert.ok(fileIds.every(Boolean))
  assert.equal(new Set(fileIds).size, 4, 'every photo card represents a distinct file')
  const overlap = album(page).getByRole('button', { name: /^View photo.* with 2 face observations$/ })
  assert.equal(await overlap.count(), 1, 'exactly one photo retains observations from both profiles')
  const overlapCard = overlap.locator('xpath=ancestor::article[1]')
  for (const profile of profiles) await overlapCard.getByText(profileLabel(profile), { exact: true }).waitFor()
  await overlap.click()
  const viewer = page.getByRole('dialog')
  const models = viewer.getByRole('combobox', { name: 'Face model' })
  await models.waitFor()
  const options = await models.locator('option').evaluateAll(rows => rows.map(row => row.value))
  assert.deepEqual(options.sort(), profiles.map(profile => profile.id).sort(), 'overlap can be viewed in both original models')
  for (const profile of profiles) {
    await models.selectOption(profile.id)
    assert.equal(await models.inputValue(), profile.id)
    assert.equal(await viewer.getByRole('button', { name: /^Select face —/ }).count(), 1, 'viewer shows one model observation at a time')
  }
  await viewer.getByRole('button', { name: 'Close photo', exact: true }).click()
}

async function verifyLocalGroups(page, { archived, current }) {
  await Promise.all([
    waitForFixtureSearch(page, archived.id),
    album(page).getByRole('button', { name: `Browse groups: ${profileLabel(archived)}`, exact: true }).click(),
  ])
  assert.equal(await page.getByRole('combobox', { name: 'Group by' }).inputValue(), 'byProfile')
  const models = page.getByRole('combobox', { name: 'Face model' })
  assert.equal(await models.inputValue(), archived.id)
  await page.getByText(/^Archived · saved albums remain available/).waitFor()
  const archiveCard = await searchFixture(page, 3)
  const archiveKey = await archiveCard.getAttribute('data-person-card')
  assert.match(archiveKey, /^cluster:[0-9a-f-]+$/i)
  await Promise.all([waitForFixtureSearch(page, current.id), models.selectOption(current.id)])
  const currentCard = await searchFixture(page, 2)
  const currentKey = await currentCard.getAttribute('data-person-card')
  assert.match(currentKey, /^cluster:[0-9a-f-]+$/i)
  assert.notEqual(currentKey, archiveKey, 'the two model views preserve distinct groups')
  await currentCard.click()
  const clusterId = currentKey.slice('cluster:'.length)
  await album(page).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('clusterId'), clusterId)
  return { clusterId, currentKey }
}

async function confirmAction(page, dialog, button, expected, revision) {
  const [response] = await Promise.all([
    responseFor(page, '/people/actions', 'POST'),
    dialog.getByRole('button', { name: button, exact: true }).click(),
  ])
  const payload = response.request().postDataJSON()
  assert.deepEqual(payload.action, expected)
  assert.ok(Number.isSafeInteger(payload.revision) && payload.revision >= 0)
  if (revision !== undefined) assert.equal(payload.revision, revision, 'confirmation uses the previewed revision')
  assert.ok((await readJson(response, button)).revision > payload.revision)
  await dialog.waitFor({ state: 'hidden' })
}

async function unlinkAndReopen(page, { clusterId, currentKey }) {
  await album(page).getByRole('button', { name: 'Unlink group', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Unlink model group' })
  await confirmAction(page, dialog, 'Unlink group', { type: 'unlink', clusterId })
  // The retained search was for the identity name, not the now-detached group.
  await page.getByRole('button', { name: 'Clear people search', exact: true }).click()
  const local = personCard(page, 'Unnamed person', 2).and(page.locator(`[data-person-card="${currentKey}"]`))
  await local.click()
  await page.getByRole('region', { name: 'Unnamed person', exact: true }).getByRole('button', { name: 'Name group', exact: true }).click()
}

async function relinkWithPreview(page, { clusterId, identityId, profiles }) {
  const dialog = page.getByRole('dialog', { name: 'Name group', exact: true })
  await dialog.getByRole('radio', { name: 'Link to an existing person', exact: true }).check()
  const choice = dialog.getByRole('radio', { name: /Synthetic overlap identity/ })
  await choice.waitFor()
  assert.equal(await choice.count(), 1, 'only the original visible identity is eligible')
  const [response] = await Promise.all([responseFor(page, '/people/link-preview', 'POST'), choice.check()])
  const impact = await readJson(response, 'link preview')
  assert.deepEqual(impact, { revision: impact.revision, sourceFiles: 2, targetFiles: 3, overlap: 1, uniqueFiles: 4, conflict: false })
  assert.deepEqual(response.request().postDataJSON(), { revision: impact.revision, clusterId, identityId })
  const panel = dialog.getByRole('region', { name: 'Link impact', exact: true })
  await panel.getByText('No conflicts found.', { exact: false }).waitFor()
  for (const profile of profiles) await panel.getByText(profileLabel(profile), { exact: true }).waitFor()
  for (const [label, count] of [['Files in this group', 2], ['Files in destination', 3], ['Files in both', 1], ['Unique files after linking', 4]]) {
    const displayed = panel.getByText(label, { exact: true }).locator('xpath=following-sibling::dd')
    assert.equal(await displayed.textContent(), String(count), label)
  }
  await confirmAction(page, dialog, 'Link group', { type: 'link', clusterId, identityId }, impact.revision)
}

const browser = await chromium.launch({
  executablePath: '/usr/bin/chromium', headless: true,
  args: [`--unsafely-treat-insecure-origin-as-secure=${origin}`],
})
try {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(15000)
  const errors = []
  page.on('pageerror', error => errors.push(error.name))
  await signIn(page)
  const [profilesResponse] = await Promise.all([responseFor(page, '/profiles'), page.goto(`${origin}/people`)])
  const catalog = await readCatalog(() => readJson(profilesResponse, 'People profile catalog'))
  const archived = catalog(faceGrant)
  const current = catalog(faceGrantS)
  assert.equal(archived.disposition, 'archived', 'the fixture retains A as an archived profile')
  const profiles = [archived, current]
  const identityId = await openIdentity(page)
  await verifyAlbum(page, profiles)
  const local = await verifyLocalGroups(page, { archived, current })
  await unlinkAndReopen(page, local)
  await relinkWithPreview(page, { clusterId: local.clusterId, identityId, profiles })
  await page.goto(`${origin}/people`)
  assert.equal(await openIdentity(page), identityId, 'a fresh read retains the original identity after relinking')
  await verifyAlbum(page, profiles)
  assert.deepEqual(errors, [])
  console.log('OK: People browser identity, model groups, overlap provenance and exact unlink/relink preview')
} finally {
  await browser.close()
}
