import assert from 'node:assert/strict'
import { faceGrant } from './face-fixture.mjs'
import { aiRegistration, readCatalog } from './ai-fixture.mjs'

export async function checkWorkerSettings(page, request, owner, fileIds) {
  const catalog = await readCatalog(() => request('/system/ai/profiles', owner))
  const faceProfile = catalog(faceGrant)
  const settings = panel => page.goto(new URL(`/settings#${panel}`, page.url()).href)
  await settings('workers-ai')
  await page.getByRole('heading', { name: 'External AI workers' }).waitFor()
  await page.getByRole('button', { name: 'Register worker' }).click()
  const registration = page.getByRole('dialog', { name: 'Register worker' })
  await registration.getByLabel('Worker name').fill('Browser fixture')
  assert.equal(await registration.getByLabel('Image task').inputValue(), '')
  await registration.getByLabel('Image task').selectOption('image.ocr')
  // OCR enrolls by task alone: the registration UI hides the model fields
  // (they are sent as '') and the worker binds its actual concrete model
  // on the worker host at registration. Face analysis below stays exact.
  assert.equal(await registration.getByLabel('Model ID').count(), 0)
  assert.equal(await registration.getByLabel('Model revision').count(), 0)
  assert.equal(await registration.getByLabel('Model profile').count(), 0)
  await registration.getByRole('button', { name: 'Add grant' }).click()
  await registration.getByLabel('Image task').last().selectOption('face.analysis')
  const profilePicker = registration.getByLabel('Model profile')
  await profilePicker.selectOption(faceProfile.id)
  assert.match(await profilePicker.locator('option:checked').textContent(), new RegExp(faceGrant.modelRevision))
  await registration.getByLabel(/I authorize this worker/).check()
  await registration.getByRole('button', { name: 'Register worker' }).click()
  const tokenDialog = page.getByRole('dialog', { name: 'One-time enrollment token' })
  await tokenDialog.getByRole('button', { name: 'Reveal token' }).click()
  const enrollmentToken = await tokenDialog.getByLabel('Enrollment token').inputValue()
  assert.ok(enrollmentToken.length > 32)
  await tokenDialog.getByRole('button', { name: 'Done' }).click()
  await page.getByText('Browser fixture', { exact: false }).first().waitFor()
  assert.equal(await page.getByLabel('Enrollment token').count(), 0)
  assert.equal((await request('/system/ai/jobs', owner)).jobs.length, 0)
  const { workerId, credential } = await request('/worker/v2/ai/register', null, 'POST', {
    enrollmentToken, ...aiRegistration, grants: [
      { task: 'image.ocr', modelId: 'fixture/ui', modelRevision: 'test-1' },
      faceGrant,
    ],
  }, 201)
  // Task-only enrollment is consumed exactly once, like exact enrollment.
  await request('/worker/v2/ai/register', null, 'POST', {
    enrollmentToken, ...aiRegistration, grants: [
      { task: 'image.ocr', modelId: 'fixture/ui', modelRevision: 'test-1' },
      faceGrant,
    ],
  }, 401)
  const session = await request('/worker/v2/ai/session', credential, 'POST', {})
  assert.ok(session.workerId === workerId && session.accessToken, 'enrolled worker gets a session')
  const heartbeat = await request('/worker/v2/ai/heartbeat', session.accessToken, 'POST', {
    ...aiRegistration, capabilities: {},
  })
  assert.equal(heartbeat.status, 'active')
  await settings('processing-ai')
  await page.reload()
  const baseline = await request('/system/ai/policy', owner)
  const consent = page.getByLabel(/I allow automatic image processing/)
  const face = page.getByLabel(/I consent to automatic face analysis/)
  const save = page.getByRole('button', { name: 'Save automatic processing' })
  assert.equal(await consent.isChecked(), false)
  await consent.check()
  assert.equal(await face.count(), 0)
  await page.getByRole('switch', { name: 'Face analysis', exact: true }).check()
  const faceRow = page.locator('li').filter({ has: page.getByRole('switch', { name: 'Face analysis', exact: true }) })
  await faceRow.getByRole('button', { name: /^Face analysis/ }).click()
  await faceRow.getByLabel('Default profile').selectOption(faceProfile.id)
  const ocrRow = page.locator('li').filter({ has: page.getByRole('switch', { name: 'Text recognition (OCR)', exact: true }) })
  await ocrRow.getByRole('switch').check()
  // Open tasks do not have a profile picker and send only task and enabled.
  assert.equal(await ocrRow.getByLabel('Default model ID').count(), 0)
  assert.equal(await ocrRow.getByLabel('Default model revision').count(), 0)
  assert.equal(await ocrRow.getByLabel('Default profile').count(), 0)
  assert.equal(await face.isChecked(), false)
  await face.check()
  await settings('jobs-ai')
  await save.waitFor({ state: 'hidden' })
  await settings('processing-ai')
  const disclosure = faceRow.getByRole('button', { name: /^Face analysis/ })
  if (await disclosure.getAttribute('aria-expanded') === 'false') await disclosure.click()
  assert.ok(await face.isChecked())
  async function saveAndRead() {
    const response = page.waitForResponse(r => r.url().endsWith('/system/ai/policy') && r.request().method() === 'PUT')
    await save.click()
    assert.equal((await response).status(), 200)
    await page.getByText(/Automatic processing saved/).waitFor()
    return request('/system/ai/policy', owner)
  }
  const enabled = await saveAndRead()
  assert.ok(enabled.consent && enabled.faceConsent)
  assert.ok(Number.isInteger(enabled.policyVersion) && enabled.policyVersion > baseline.policyVersion)
  assert.deepEqual(enabled.tasks.filter(t => t.enabled).map(t => t.task).sort(), ['face.analysis', 'image.ocr'])
  const ocrEnabled = enabled.tasks.find(t => t.task === 'image.ocr')
  assert.deepEqual(ocrEnabled, { task: 'image.ocr', enabled: true })
  const faceEnabled = enabled.tasks.find(t => t.task === 'face.analysis')
  assert.ok(faceEnabled.profileId === faceProfile.id)
  await page.getByRole('button', { name: 'Run tasks', exact: true }).click()
  const profile = page.getByRole('combobox', { name: 'Image task', exact: true })
  await profile.selectOption(JSON.stringify([faceProfile.id, workerId]))
  await page.getByRole('button', { name: 'Try one image' }).click()
  const trial = page.getByRole('dialog', { name: 'Try one image' })
  await trial.getByLabel('Recent Gallery image').selectOption(fileIds[0])
  assert.ok(await trial.getByRole('button', { name: 'Queue one preview' }).isDisabled())
  await trial.getByLabel(/I allow biometric face analysis/).check()
  await trial.getByRole('button', { name: 'Queue one preview' }).click()
  await page.getByText(/One image queued/).waitFor()
  await trial.waitFor({ state: 'hidden' })
  const { jobs, counts } = await request(`/system/ai/jobs?workerId=${workerId}`, owner)
  assert.equal(counts.queued, 1)
  assert.equal(jobs[0].task, 'face.analysis')
  // Face is exact: queued with its concrete model; never blanked.
  assert.equal(jobs[0].modelId, faceGrant.modelId)
  assert.equal(jobs[0].modelRevision, faceGrant.modelRevision)
  assert.ok(jobs[0].profileId === faceProfile.id)
  console.log('OK: admin enrollment does not auto-index; UI queues a single image after explicit selection')
  await consent.uncheck()
  const disabled = await saveAndRead()
  assert.ok(!disabled.consent && !disabled.faceConsent)
  assert.ok(disabled.policyVersion > enabled.policyVersion)
  assert.equal((await request(`/system/ai/jobs?workerId=${workerId}`, owner)).counts.queued, 1)
  // The later synthetic workers share this exact face grant; they must not claim the UI fixture.
  await request(`/system/ai/jobs/${jobs[0].id}/cancel`, owner, 'POST')
  await request(`/system/ai/workers/${workerId}`, owner, 'PATCH', { status: 'revoked' })
  console.log('OK: separate automatic face consent, policy save and withdrawal preserve manual jobs')
  if (process.env.AI_QDRANT_URL) {
    await settings('processing-index')
    const image = page.getByLabel(/I allow indexing of image embeddings/)
    const biometric = page.getByLabel(/I consent to indexing biometric face vectors/)
    const saveIndex = page.getByRole('button', { name: 'Save indexing choices' })
    await image.waitFor()
    assert.ok(!await image.isChecked() && !await biometric.isChecked())
    for (const allowed of [true, false]) {
      await image.setChecked(allowed)
      const saved = page.waitForResponse(r => r.url().endsWith('/system/ai/vector/policy') && r.request().method() === 'PUT')
      await saveIndex.click()
      assert.deepEqual(await (await saved).json(), { image: allowed, face: false })
    }
    console.log('OK: explicit indexing consent and withdrawal while Qdrant is offline; biometric indexing remains off')
  }
}
