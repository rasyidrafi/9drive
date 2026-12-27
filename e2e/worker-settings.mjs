import assert from 'node:assert/strict'
import { faceGrant } from './face-fixture.mjs'

export async function checkWorkerSettings(page, request, owner, fileIds) {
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
  await registration.getByRole('button', { name: 'Add grant' }).click()
  await registration.getByLabel('Image task').last().selectOption('face.analysis')
  assert.equal(await registration.getByLabel('Model ID').last().inputValue(), faceGrant.modelId)
  assert.equal(await registration.getByLabel('Model revision').last().inputValue(), faceGrant.modelRevision)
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
  const { workerId } = await request('/worker/v2/ai/register', null, 'POST', {
    enrollmentToken, protocolVersion: 2, grants: [
      { task: 'image.ocr', modelId: 'fixture/ui', modelRevision: 'test-1' },
      faceGrant,
    ],
  }, 201)
  // Task-only enrollment is consumed exactly once, like exact enrollment.
  await request('/worker/v2/ai/register', null, 'POST', {
    enrollmentToken, protocolVersion: 2, grants: [
      { task: 'image.ocr', modelId: 'fixture/ui', modelRevision: 'test-1' },
      faceGrant,
    ],
  }, 401)
  await settings('processing-ai')
  await page.reload()
  const consent = page.getByLabel(/I allow automatic image processing/)
  const face = page.getByLabel(/I consent to automatic face analysis/)
  const save = page.getByRole('button', { name: 'Save automatic processing' })
  assert.equal(await consent.isChecked(), false)
  await consent.check()
  assert.equal(await face.count(), 0)
  await page.getByRole('switch', { name: 'Face analysis', exact: true }).check()
  const ocrRow = page.locator('li').filter({ has: page.getByRole('switch', { name: 'Text recognition (OCR)', exact: true }) })
  await ocrRow.getByRole('switch').check()
  // Agnostic automatic tasks hide the model fields and send ''/''.
  assert.equal(await ocrRow.getByLabel('Default model ID').count(), 0)
  assert.equal(await ocrRow.getByLabel('Default model revision').count(), 0)
  assert.equal(await face.isChecked(), false)
  await face.check()
  await settings('jobs-ai')
  await save.waitFor({ state: 'hidden' })
  await settings('processing-ai')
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
  assert.deepEqual(enabled.tasks.filter(t => t.enabled).map(t => t.task).sort(), ['face.analysis', 'image.ocr'])
  const ocrEnabled = enabled.tasks.find(t => t.task === 'image.ocr')
  assert.equal(ocrEnabled.modelId, '')
  assert.equal(ocrEnabled.modelRevision, '')
  const faceEnabled = enabled.tasks.find(t => t.task === 'face.analysis')
  assert.equal(faceEnabled.modelId, faceGrant.modelId)
  assert.equal(faceEnabled.modelRevision, faceGrant.modelRevision)
  await page.getByRole('button', { name: 'Run tasks', exact: true }).click()
  const profile = page.getByRole('combobox', { name: 'Image task', exact: true })
  await profile.selectOption('face.analysis')
  await page.getByRole('button', { name: 'Try one image' }).click()
  const trial = page.getByRole('dialog', { name: 'Try one image' })
  await trial.getByLabel('Recent Gallery image').selectOption(fileIds[0])
  assert.ok(await trial.getByRole('button', { name: 'Queue one preview' }).isDisabled())
  await trial.getByLabel(/I allow biometric face analysis/).check()
  await trial.getByRole('button', { name: 'Queue one preview' }).click()
  await trial.getByText(/One image queued/).waitFor()
  await trial.getByRole('button', { name: 'Done' }).click()
  const { jobs, counts } = await request(`/system/ai/jobs?workerId=${workerId}`, owner)
  assert.equal(counts.queued, 1)
  assert.equal(jobs[0].task, 'face.analysis')
  // Face is exact: queued with its concrete model; never blanked.
  assert.equal(jobs[0].modelId, faceGrant.modelId)
  assert.equal(jobs[0].modelRevision, faceGrant.modelRevision)
  console.log('OK: admin enrollment does not auto-index; UI queues a single image after explicit selection')
  await consent.uncheck()
  const disabled = await saveAndRead()
  assert.ok(!disabled.consent && !disabled.faceConsent)
  assert.equal((await request(`/system/ai/jobs?workerId=${workerId}`, owner)).counts.queued, 1)
  // The later synthetic workers share this exact face grant; they must not claim the UI fixture.
  await request(`/system/ai/jobs/${jobs[0].id}/cancel`, owner, 'POST')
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
