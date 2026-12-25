import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

async function reviewCandidate(paging = false) {
  const origin = 'http://frontend'
  const browser = await chromium.launch({ executablePath: '/usr/bin/chromium', headless: true,
    args: [`--unsafely-treat-insecure-origin-as-secure=${origin}`] })
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' })
    page.setDefaultTimeout(12000)
    const button = name => page.getByRole('button', { name, exact: typeof name === 'string' })
    await page.goto(origin + '/login')
    await page.getByLabel('Email', { exact: true }).fill('owner@example.invalid')
    await page.getByLabel('Password', { exact: true }).fill(process.env.FIXTURE_PASSWORD)
    await button('Login').click()
    await page.waitForURL('**/all-files')
    await page.goto(origin + '/people')
    if (paging) {
      await page.setViewportSize({ width: 390, height: 844 })
      await button('Unassigned').click()
      await page.locator('[data-face]').nth(39).waitFor()
      assert.equal(await page.locator('[data-face]').count(), 40)
      await button('Next').focus()
      await page.keyboard.press('Enter')
      await page.getByText(/Page 2 of 2/).waitFor()
      await page.waitForFunction(() => document.querySelectorAll('[data-face]').length < 40)
      const target = page.getByRole('checkbox').first()
      await target.focus()
      await page.keyboard.press('Space')
      await button('Create person').click()
      const dialog = page.getByRole('dialog')
      await dialog.waitFor()
      await page.waitForFunction(() => document.querySelector('dialog[open]')?.contains(document.activeElement))
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      assert.ok(await target.isChecked())
      console.log('OK: mobile face pagination, keyboard selection, dialog focus and cancellation')
      return
    }
    await button(/^Review \(1\)/).click()
    await page.locator('[data-face]').first().click()
    await page.getByText('Is this Andi?', { exact: true }).waitFor()
    await button('No').click()
    await page.getByRole('dialog').getByRole('button', { name: 'Reject faces' }).click()
    await button(/^Review \(0\)/).waitFor()
    console.log('OK: browser reviewed and rejected an ambiguous face')
  } finally { await browser.close() }
}

// Run after the vector index rebuild/count checks so this can change source data.
export async function adaptive({ A, call, until, makeWorker, runJob, upload, fileByName, faceResult,
  reprocess, claimJob, completeJob, deleteResult, putPolicy }) {
  const api = (path, data, expected, method) => call(`/system/ai/people${path}`, A, data, expected, undefined, method)
  const status = () => api('/status')
  const act = async action => api('/actions', { revision: (await status()).revision, action })
  const person = id => api(`/faces?view=person&personId=${id}`)
  const unassigned = () => api('/faces?view=unassigned')
  const worker = await makeWorker(A, 'face.analysis', 'v2')
  async function fixture(n, vector) {
    const name = `phase4-${n}.png`
    await upload(A, name)
    const jobId = await runJob(A, worker, name, faceResult([vector]))
    return { name, jobId, fileId: await fileByName(A, name) }
  }
  await api('/policy', { revision: (await status()).revision, enabled: true }, 200, 'PUT')
  const a = await fixture(1, [1,0,0])
  const b = await fixture(2, [1,0,0])
  const group = await until(async () => (await api('/people')).items.find(p => p.photoCount === 2), 'bootstrap grouping')
  const initial = await person(group.id)
  assert.ok(initial.items.every(face => !face.confirmed && [a.fileId,b.fileId].includes(face.fileId)))
  await act({ type: 'rename', personId: group.id, name: 'Andi' })
  await act({ type: 'confirm', personId: group.id, ids: initial.items.map(f => f.id) })
  const c = await fixture(3, [0.87,0.493,0])
  const candidate = await until(async () => (await api('/faces?view=review')).items.find(f => f.fileId === c.fileId), 'review-band candidate')
  assert.equal(candidate.suggestion.name, 'Andi')
  await reviewCandidate()
  assert.ok(!(await api('/faces?view=review')).items.some(f => f.id === candidate.id))
  await act({ type: 'create', ids: [candidate.id], name: 'Budi' })
  const other = (await api('/people')).items.find(p => p.name === 'Budi')
  const d = await fixture(4, [0.84,0.543,0])
  const predicted = await until(async () => (await person(other.id)).items.find(f => f.fileId === d.fileId), 'adaptive placement on new observation')
  assert.ok(!predicted.confirmed && (await person(group.id)).total === 2)
  console.log('OK: bootstrap, ambiguous review, rejection, manual correction and adaptive placement of another synthetic face')
  await act({ type: 'confirm', personId: other.id, ids: [predicted.id] })
  await call('/files/batch', A, { fileIds: [d.fileId] }, 200, undefined, 'DELETE')
  assert.equal((await person(other.id)).total, 1)
  await api(`/faces/${predicted.id}/thumbnail`, undefined, 404)
  await call('/files/batch/restore', A, { fileIds: [d.fileId] })
  assert.ok((await person(other.id)).items.some(f => f.id === predicted.id && f.confirmed))
  await putPolicy(A, true, false)
  await api('/people', undefined, 403)
  await api(`/faces/${predicted.id}/thumbnail`, undefined, 404)
  await putPolicy(A, true, true)
  await reprocess(A, d.jobId, true)
  assert.equal((await person(other.id)).total, 1)
  await completeJob(worker.token, await claimJob(A, worker, d.name), faceResult([[0,-1,0]]))
  const replacement = await until(async () => (await unassigned()).items.find(f => f.fileId === d.fileId), 'new observation after reprocessing')
  assert.ok(!replacement.confirmed && replacement.id !== predicted.id)
  await deleteResult(A, d.jobId)
  assert.ok(!(await unassigned()).items.some(f => f.id === replacement.id))
  await call('/files/batch', A, { fileIds: [c.fileId] }, 200, undefined, 'DELETE')
  await call('/files/batch/permanent', A, { fileIds: [c.fileId] }, 200, undefined, 'DELETE')
  assert.equal((await person(other.id)).total, 0)
  assert.equal((await person(group.id)).total, 2)
  console.log('OK: Trash, restore, withdrawal, changed slot on reprocessing, result deletion and permanent deletion')
  const uncalibrated = await makeWorker(A, 'face.analysis', 'v1')
  for (const n of [1,2,3]) {
    const name = `paging-${n}.png`
    await upload(A, name)
    await runJob(A, uncalibrated, name, faceResult(Array.from({ length: 16 }, () => [1,0,0])))
  }
  await until(async () => (await unassigned()).total >= 48, 'unassigned pagination fixtures')
  await reviewCandidate(true)
}
