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

function faceInFileResults(body) {
  const task = body.tasks.find(row => row.task === 'face.analysis')
  const frames = (task?.jobs ?? []).flatMap(job => job.output?.detections ?? []).flatMap(track => track.frames ?? [])
  const faces = frames.flatMap(frame => frame.person ? [{ ...frame.person, frameIndex: frame.frameIndex }] : [])
  assert.equal(faces.length, 1, 'disposable file has one face observation')
  return faces[0]
}

function waitForFileResults(page) {
  return page.waitForResponse(response => /^\/api\/system\/ai\/files\/[0-9a-f-]+\/results$/i.test(new URL(response.url()).pathname) &&
    response.request().method() === 'GET')
}

function matchesFaceVariant(item, id, ignored) {
  return item?.id === id && item.ignored === ignored && item.frame === undefined
}

function faceBatchResponse(response, id, ignored) {
  const request = response.request()
  if (new URL(response.url()).pathname !== '/api/system/ai/people/faces/thumbnails' || request.method() !== 'POST') return false
  const body = request.postDataJSON()
  return Array.isArray(body?.items) && body.items.some(item => matchesFaceVariant(item, id, ignored))
}

async function openFaceVariant(page, { face, view, label, ignored }) {
  const batches = []
  const capture = response => { if (faceBatchResponse(response, face.id, ignored)) batches.push(response) }
  page.on('response', capture)
  try {
    const listing = page.waitForResponse(response => {
      const url = new URL(response.url())
      return url.pathname === '/api/system/ai/people/faces' && url.searchParams.get('view') === view &&
        url.searchParams.get('profileId') === face.profileId && response.request().method() === 'GET'
    })
    await page.getByRole('button', { name: label, exact: true }).click()
    const body = await readJson(await listing, `${label} face list`)
    const row = body.items.find(item => item.id === face.id)
    assert.ok(row, `${label} listing contains the requested face`)
    assert.equal(row.ignored === true, ignored, `${label} listing has the current disposition`)
    const card = page.locator(`button[data-face="${face.id}"]`).locator('xpath=ancestor::article[1]')
    await card.waitFor()
    await card.scrollIntoViewIfNeeded()

    const listed = (body.thumbnailGrants ?? []).find(item => matchesFaceVariant(item, face.id, ignored))
    if (listed) {
      assert.equal(listed.state, 'ready', `${label} listing grants a ready crop`)
      assert.equal(listed.local, true, `${label} listing uses a local receipt`)
    } else {
      const response = batches.find(item => faceBatchResponse(item, face.id, ignored)) ??
        await page.waitForResponse(item => faceBatchResponse(item, face.id, ignored))
      const grants = await readJson(response, `${label} face authorization`)
      const grant = grants.items.find(item => matchesFaceVariant(item, face.id, ignored))
      assert.ok(grant, `${label} batch returns the exact face variant`)
      assert.ok(grant.state === 'ready' || grant.state === 'resolve', `${label} face is authorized`)
    }
    const image = card.locator(`button[data-face="${face.id}"] .private-thumbnail[data-ready="true"] img`)
    await image.waitFor({ state: 'visible' })
    assert.ok(await image.evaluate(element => element.complete && element.naturalWidth > 0 && element.naturalHeight > 0),
      `${label} authorized face crop renders successfully`)
    return card
  } finally {
    page.off('response', capture)
  }
}

async function verifyIgnoreRestore(page) {
  const name = 'people-ignore-roundtrip.png'
  await page.goto(`${origin}/search?q=${encodeURIComponent(name)}`)
  const file = page.locator(`button[title^="${name}"]`)
  await file.waitFor()
  await file.click()
  await page.getByRole('button', { name: 'File details', exact: true }).click()
  const details = page.getByRole('complementary', { name: 'File details', exact: true })
  const initialResults = waitForFileResults(page)
  await details.getByRole('button', { name: 'AI results', exact: true }).click()
  const face = faceInFileResults(await readJson(await initialResults, 'initial disposable file results'))
  assert.ok(face.id && face.personId && face.name === 'Ignore regression face', 'fixture starts assigned to its disposable person')
  await details.getByRole('button', { name: /Face & object detection/ }).click()

  const ignoreDialog = page.getByRole('dialog', { name: 'Ignore this face?', exact: true })
  await Promise.all([
    details.getByRole('button', { name: 'Ignore face', exact: true }).click(),
    ignoreDialog.waitFor(),
  ])
  assert.match(await ignoreDialog.textContent(), /Only this face in the selected frame will be ignored/)
  const ignoredResults = waitForFileResults(page)
  const ignoreResponse = responseFor(page, `/people/faces/${face.id}/frame-action`, 'POST')
  const [ignoredList, ignoredAction] = await Promise.all([
    ignoredResults,
    ignoreResponse,
    ignoreDialog.getByRole('button', { name: 'Ignore face', exact: true }).click(),
  ]).then(async ([list, action]) => [await readJson(list, 'ignored file results'), action])
  const ignoreRequest = ignoredAction.request().postDataJSON()
  assert.deepEqual(ignoreRequest, { revision: face.revision, frameIndex: face.frameIndex, action: { type: 'ignore' } })
  assert.equal(ignoredAction.status(), 200)
  const ignoredRevision = await ignoredAction.json()
  assert.equal(ignoredRevision.revision, ignoreRequest.revision + 1)
  const ignored = faceInFileResults(ignoredList)
  assert.ok(ignored.ignored && ignored.personId === null && ignored.name === null, 'file results retain the ignored face without its old assignment')
  assert.ok(ignored.revision >= ignoredRevision.revision, 'ignored file result carries the current owner revision')
  await details.getByRole('img', { name: 'Ignored face', exact: true }).waitFor()
  const restore = details.getByRole('button', { name: 'Restore', exact: true })
  await restore.waitFor()

  const frameRestoreDialog = page.getByRole('dialog', { name: 'Restore this face?', exact: true })
  await Promise.all([restore.click(), frameRestoreDialog.waitFor()])
  assert.match(await frameRestoreDialog.textContent(), /return to Unassigned.*previous assignment will not be restored/)
  const restoredResults = waitForFileResults(page)
  const restoreResponse = responseFor(page, `/people/faces/${face.id}/frame-action`, 'POST')
  const [restoredList, restoredAction] = await Promise.all([
    restoredResults,
    restoreResponse,
    frameRestoreDialog.getByRole('button', { name: 'Restore face', exact: true }).click(),
  ]).then(async ([list, action]) => [await readJson(list, 'restored file results'), action])
  const restoreRequest = restoredAction.request().postDataJSON()
  assert.deepEqual(restoreRequest, { revision: ignored.revision, frameIndex: face.frameIndex, action: { type: 'restore' } })
  assert.equal(restoredAction.status(), 200)
  assert.equal((await restoredAction.json()).revision, restoreRequest.revision + 1)
  const restored = faceInFileResults(restoredList)
  assert.ok(!restored.ignored && restored.personId === null && restored.name === null, 'Restore returns the face to Unassigned')
  await details.getByText('Unnamed face', { exact: true }).waitFor()
  await details.getByRole('button', { name: 'Ignore face', exact: true }).waitFor()

  await page.goto(`${origin}/people?view=unassigned&profileId=${face.profileId}`)
  const faceCard = page.locator(`button[data-face="${face.id}"]`).locator('xpath=ancestor::article[1]')
  await faceCard.waitFor()
  await faceCard.getByRole('checkbox').check()
  const ignoreFacesDialog = page.getByRole('dialog', { name: 'Ignore faces?', exact: true })
  await page.getByRole('button', { name: 'Ignore faces', exact: true }).click()
  await ignoreFacesDialog.waitFor()
  assert.match(await ignoreFacesDialog.textContent(), /excluded from automatic grouping and matching/)
  await confirmAction(page, ignoreFacesDialog, 'Ignore faces', { type: 'ignore', ids: [face.id] })
  await faceCard.waitFor({ state: 'detached' })

  const ignoredCard = await openFaceVariant(page, { face, view: 'ignored', label: 'Ignored', ignored: true })
  await ignoredCard.getByRole('checkbox').check()
  const restoreDialog = page.getByRole('dialog', { name: 'Restore faces?', exact: true })
  await page.getByRole('button', { name: 'Restore faces', exact: true }).click()
  await restoreDialog.waitFor()
  assert.match(await restoreDialog.textContent(), /Previous assignments won’t be restored/)
  await confirmAction(page, restoreDialog, 'Restore faces', { type: 'restore', ids: [face.id] })
  await ignoredCard.waitFor({ state: 'detached' })

  await openFaceVariant(page, { face, view: 'unassigned', label: 'Unassigned', ignored: false })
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
  assert.equal((await readJson(response, button)).revision, payload.revision + 1, 'one disposition advances revision once')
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
  await verifyIgnoreRestore(page)
  assert.deepEqual(errors, [])
  console.log('OK: People browser identity, model groups, unlink/relink preview and Ignore/Restore')
} finally {
  await browser.close()
}
