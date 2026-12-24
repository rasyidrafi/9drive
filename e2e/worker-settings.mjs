import assert from 'node:assert/strict'

export async function checkWorkerSettings(page, request, owner, fileIds) {
  await page.getByRole('heading', { name: 'Machine learning' }).waitFor()
  await page.getByRole('button', { name: 'Register worker' }).click()
  const registration = page.getByRole('dialog', { name: 'Register worker' })
  await registration.getByLabel('Worker name').fill('Browser fixture')
  await registration.getByLabel('Model ID').fill('fixture/ui')
  await registration.getByLabel('Model revision').fill('test-1')
  assert.equal(await registration.getByLabel('Image task').inputValue(), '')
  await registration.getByLabel('Image task').selectOption('image.ocr')
  await registration.getByRole('button', { name: 'Add grant' }).click()
  await registration.getByLabel('Image task').last().selectOption('face.analysis')
  await registration.getByLabel('Model ID').last().fill('fixture/face')
  await registration.getByLabel('Model revision').last().fill('test-2')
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
  const { workerId } = await request('/worker/v1/register', null, 'POST', {
    enrollmentToken, protocolVersion: 1, grants: [
      { task: 'image.ocr', modelId: 'fixture/ui', modelRevision: 'test-1' },
      { task: 'face.analysis', modelId: 'fixture/face', modelRevision: 'test-2' },
    ],
  }, 201)
  await page.getByRole('button', { name: 'Refresh workers' }).click()
  const profile = page.getByLabel('Worker profile')
  await profile.selectOption({ label: 'Browser fixture · Face analysis · fixture/face @ test-2' })
  await page.getByRole('button', { name: 'Try one image' }).click()
  const trial = page.getByRole('dialog', { name: 'Try one image' })
  await trial.getByLabel('Recent Gallery image').selectOption(fileIds[0])
  assert.ok(await trial.getByRole('button', { name: 'Queue one preview' }).isDisabled())
  await trial.getByLabel(/I allow face analysis/).check()
  await trial.getByRole('button', { name: 'Queue one preview' }).click()
  await trial.getByText(/One image queued/).waitFor()
  await trial.getByRole('button', { name: 'Done' }).click()
  const { jobs, counts } = await request(`/system/ai/jobs?workerId=${workerId}`, owner)
  assert.equal(counts.queued, 1)
  assert.equal(jobs[0].task, 'face.analysis')
  console.log('OK: admin enrollment does not auto-index; UI queues a single image after explicit selection')
}
