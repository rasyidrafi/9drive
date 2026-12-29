import assert from 'node:assert/strict'

// Uses only the isolated Compose frontend and disposable fixture accounts.
export async function checkProcessingWorkers(page, request, owner, other, ai) {
  const discovery = await request('/worker/v2/tasks')
  assert.equal(discovery.protocolVersion, 2)
  assert.ok(!('compatibility' in discovery))
  for (const family of ['media', 'compression', 'processing', 'ai']) {
    const namespace = discovery.namespaces[family]
    assert.equal(namespace.mount, `/worker/v2/${family}`)
    assert.equal(namespace.leaseHeader, 'X-Worker-Lease')
    assert.ok(!('legacyMount' in namespace))
  }
  assert.equal(discovery.namespaces.ai.available, ai)
  await request('/system/workers/processing', other, 'GET', null, 403)
  const { token } = await request('/system/workers/processing', owner, 'POST', {
    name: 'E2E external processing', tasks: ['image.rendition'], trusted: true,
  }, 201)
  const registry = await request('/system/workers', owner)
  const worker = registry.workers.find(item => item.name === 'E2E external processing')
  assert.ok(worker)
  const base = '/worker/v2/processing'
  const heartbeat = { protocolVersion: 2, capabilities: { tasks: ['image.rendition'], concurrency: 1 } }
  await request(`${base}/heartbeat`, token, 'POST', heartbeat)
  await request(`${base}/heartbeat`, token, 'POST', { ...heartbeat, unexpected: true }, 400)
  await request(`${base}/heartbeat`, owner, 'POST', heartbeat, 401)
  assert.equal((await request(`${base}/claim`, token, 'POST', {})).job, null)

  await page.goto(new URL('/settings#workers', page.url()).href)
  await page.getByRole('heading', { name: 'Processing routing' }).waitFor()
  await page.getByText('E2E external processing', { exact: true }).waitFor()
  const routing = page.getByLabel('Image renditions routing')
  const previous = await routing.inputValue()
  assert.equal(previous, 'external-only')
  await routing.selectOption('specific')
  await page.getByLabel('Image renditions external worker').selectOption(worker.id)
  await page.getByRole('button', { name: 'Save routing' }).click()
  await page.getByText('Processing routing saved.', { exact: true }).waitFor()
  await page.reload()
  assert.equal(await page.getByLabel('Image renditions routing').inputValue(), 'specific')
  assert.equal(await page.getByLabel('Image renditions external worker').inputValue(), worker.id)
  await page.getByLabel('Image renditions routing').selectOption(previous)
  await page.getByRole('button', { name: 'Save routing' }).click()
  await page.getByText('Processing routing saved.', { exact: true }).waitFor()
  await request(`/system/workers/processing/${worker.id}/revoke`, owner, 'POST', {}, 204)
  await request(`${base}/heartbeat`, token, 'POST', heartbeat, 401)
  console.log('OK: v2 discovery, external worker registration, routing persistence and revocation')
}
