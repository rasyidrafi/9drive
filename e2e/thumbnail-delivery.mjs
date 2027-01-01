import { fetchStorageRedirect } from './direct-storage.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

function thumbnailPath(fileId, version) {
  const base = `/files/${encodeURIComponent(fileId)}/thumbnail`
  return version === undefined ? base : `${base}?v=${encodeURIComponent(version)}`
}

function assertWebp(bytes) {
  assert.ok(bytes.length > 20)
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF')
  assert.equal(bytes.subarray(8, 12).toString(), 'WEBP')
}

function assertReceipt(bytes, grant) {
  assertWebp(bytes)
  assert.equal(bytes.length, grant.bytes)
  assert.equal(createHash('sha256').update(bytes).digest('hex'), grant.digest)
}

async function readDirectGrant(grant) {
  const url = new URL(grant.url)
  assert.equal(url.origin, 'https://s3:5000', 'direct thumbnail must use isolated storage')
  assert.ok(url.searchParams.has('X-Amz-Signature'))
  const signed = url.searchParams.get('X-Amz-SignedHeaders')?.split(';') ?? []
  assert.ok(url.searchParams.get('versionId') || (grant.ifMatch && signed.includes('if-match')), 'direct thumbnail must be pinned')
  const response = await fetch(url, { headers: grant.ifMatch ? { 'If-Match': grant.ifMatch } : {},
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30_000) })
  assert.equal(response.status, 200)
  const bytes = Buffer.from(await response.arrayBuffer())
  assertReceipt(bytes, grant)
  return bytes
}

function itemBytes(body, index, count) {
  assert.ok(body.length >= count * 4, 'thumbnail batch needs a complete size table')
  let offset = count * 4
  let selected
  for (let current = 0; current < count; current++) {
    const length = body.readUInt32BE(current * 4)
    assert.ok(offset + length <= body.length, 'thumbnail batch body is truncated')
    if (current === index) selected = body.subarray(offset, offset + length)
    offset += length
  }
  assert.equal(offset, body.length, 'thumbnail batch has unexpected trailing bytes')
  assert.ok(selected, 'missing thumbnail batch item')
  return selected
}

async function waitForStoredCover(page, { id, revision }) {
  await page.waitForFunction(async ({ id, revision }) => await new Promise(resolve => {
    const open = indexedDB.open('9drive.private-covers', 1)
    open.onerror = () => resolve(false)
    open.onupgradeneeded = () => { open.transaction.abort(); resolve(false) }
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('metadata', 'readonly')
        const request = tx.objectStore('metadata').get(id)
        request.onsuccess = () => { db.close(); resolve(request.result?.revision === revision) }
        request.onerror = () => { db.close(); resolve(false) }
      } catch { db.close(); resolve(false) }
    }
  }), { id, revision })
}

async function assertLoaded(image) {
  // WHY: Worker-produced covers are asynchronous; readiness can exceed the
  // default 15s wait under load.
  await image.waitFor({ timeout: 60_000 })
  await image.page().waitForFunction(node => node.complete && node.naturalWidth > 0, await image.elementHandle(), { timeout: 60_000 })
}

async function checkResidentTransition({ page, file, grant, label, action, image }) {
  const requests = []
  const reads = []
  const authorizations = []
  const pending = []
  const onRequest = request => {
    const url = new URL(request.url())
    if (url.pathname === `/api/files/${encodeURIComponent(file.id)}/thumbnail` ||
        /\/\.9drive-private\/(?:thumb|processing)\//.test(url.pathname)) requests.push(url.pathname)
  }
  const onResponse = response => {
    const request = response.request()
    const url = new URL(response.url())
    if (request.method() === 'GET' && ['/api/gallery', '/api/files'].includes(url.pathname) && response.ok()) {
      pending.push(response.json().then(body => {
        if (body.thumbnailGrants?.some(item => item.id === file.id && item.state === 'ready' && item.revision === grant.revision)) {
          authorizations.push('listing')
        }
      }))
    }
    if (request.method() === 'POST' && url.pathname === '/api/files/batch/thumbnails' && response.ok()) {
      const items = request.postDataJSON()?.items ?? []
      if (items.some(item => item.id === file.id)) pending.push(response.json().then(body => {
        if (body.items?.some(item => item.id === file.id && item.state === 'ready' && item.revision === grant.revision)) {
          authorizations.push('batch')
        }
      }))
    }
    if (request.method() === 'POST' && url.pathname === '/api/files/batch/thumbnail-bytes' && response.ok()) {
      const items = request.postDataJSON()?.items ?? []
      const index = items.findIndex(item => item.id === file.id)
      if (index >= 0) pending.push(response.body().then(body => { reads.push(itemBytes(body, index, items.length).length) }))
    }
  }
  page.on('request', onRequest)
  page.on('response', onResponse)
  try {
    await action()
    await assertLoaded(image)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    await Promise.all(pending)
    assert.ok(authorizations.length > 0, `${label} must freshly authorize the cover`)
    assert.deepEqual(requests, [], `${label} must not refetch image objects`)
    assert.ok(reads.every(length => length === 0), `${label} must not receive redundant thumbnail bytes`)
  } finally {
    page.off('request', onRequest)
    page.off('response', onResponse)
  }
}

export async function checkThumbnailDelivery({ page, origin, owner, other, file }) {
  const version = file.thumbnailVersion
  assert.equal(typeof version, 'string')
  assert.ok(version.length > 0)
  const versioned = thumbnailPath(file.id, version)
  const unversioned = thumbnailPath(file.id)
  const get = (path, token, headers = {}) => fetch(`${origin}/api${path}`, {
    redirect: 'manual', headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  })
  const post = (path, token, items) => fetch(`${origin}/api${path}`, {
    method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ items }),
  })

  const grantResponse = await post('/files/batch/thumbnails', owner, [{ id: file.id, version }])
  assert.equal(grantResponse.status, 200)
  assert.match(grantResponse.headers.get('cache-control') ?? '', /no-store/i)
  const { items } = await grantResponse.json()
  assert.equal(items.length, 1)
  const grant = items[0]
  assert.equal(grant.id, file.id)
  assert.equal(grant.state, 'ready')
  assert.ok(grant.version === version || grant.version.startsWith(`${version}.`))
  assert.match(grant.revision, /^[a-f0-9]{64}$/)
  assert.match(grant.digest, /^[a-f0-9]{64}$/)
  assert.ok(Number.isSafeInteger(grant.bytes) && grant.bytes > 0)
  const request = { id: file.id, version: grant.version, revision: grant.revision }
  const local = await post('/files/batch/thumbnail-bytes', owner, [request])
  assert.equal(local.status, 200)
  assert.match(local.headers.get('cache-control') ?? '', /no-store/i)
  const localBytes = itemBytes(Buffer.from(await local.arrayBuffer()), 0, 1)
  if (grant.local === true) assertReceipt(localBytes, grant)
  else {
    assert.equal(typeof grant.url, 'string', 'nonresident verified cover must have a direct storage grant')
    await readDirectGrant(grant)
    if (localBytes.length) assertReceipt(localBytes, grant)
  }
  const knownResponse = await post('/files/batch/thumbnails', owner, [{ id: file.id, version, known: grant.revision }])
  assert.equal(knownResponse.status, 200)
  const known = (await knownResponse.json()).items[0]
  assert.equal(known.state, 'ready')
  assert.equal(known.revision, grant.revision)
  assert.ok(known.local === true || known.cached === true)
  assert.equal(known.url, undefined)

  for (const path of [versioned, unversioned]) {
    const response = await get(path, owner)
    assert.match(response.headers.get('cache-control') ?? '', /no-store/i)
    const image = response.status === 302 ? await fetchStorageRedirect(response) : response
    assert.equal(image.status, 200)
    assertReceipt(Buffer.from(await image.arrayBuffer()), grant)
  }
  for (const [token, expected] of [[null, 401], [other, 404]]) {
    const denied = await get(versioned, token, { 'If-None-Match': '*' })
    assert.equal(denied.status, expected)
    assert.equal(denied.headers.get('location'), null)
    assert.match(denied.headers.get('cache-control') ?? '', /no-store/i)
    await denied.arrayBuffer()
  }
  const anonymousGrant = await post('/files/batch/thumbnails', null, [{ id: file.id, version }])
  assert.equal(anonymousGrant.status, 401)
  const foreignGrant = await post('/files/batch/thumbnails', other, [{ id: file.id, version }])
  assert.equal(foreignGrant.status, 200)
  assert.equal((await foreignGrant.json()).items[0].state, 'denied')
  const anonymousBytes = await post('/files/batch/thumbnail-bytes', null, [request])
  assert.equal(anonymousBytes.status, 401)
  const foreignBytes = await post('/files/batch/thumbnail-bytes', other, [request])
  assert.equal(foreignBytes.status, 200)
  assert.equal(itemBytes(Buffer.from(await foreignBytes.arrayBuffer()), 0, 1).length, 0)
  const wrongVersion = version === '0'.repeat(64) ? 'f'.repeat(64) : '0'.repeat(64)
  const staleGrant = await post('/files/batch/thumbnails', owner, [{ id: file.id, version: wrongVersion }])
  assert.equal(staleGrant.status, 200)
  assert.equal((await staleGrant.json()).items[0].stale, true)
  const staleBytes = await post('/files/batch/thumbnail-bytes', owner, [{ ...request, version: wrongVersion }])
  assert.equal(staleBytes.status, 200)
  assert.equal(itemBytes(Buffer.from(await staleBytes.arrayBuffer()), 0, 1).length, 0)
  const stale = await get(thumbnailPath(file.id, 'stale'), owner)
  assert.equal(stale.status, 409)
  await stale.arrayBuffer()

  const galleryImage = page.locator(`article[data-gallery-item="${file.id}"] .private-thumbnail[data-ready="true"] img`)
  const driveImage = page.locator('.folio-item').filter({ hasText: 'sample.png' }).locator('.private-thumbnail[data-ready="true"] img')
  await assertLoaded(galleryImage)
  await waitForStoredCover(page, { id: file.id, revision: grant.revision })
  await checkResidentTransition({ page, file, grant, label: 'Files remount', image: driveImage, action: async () => {
    await page.getByRole('link', { name: 'My drive', exact: true }).click()
    await page.waitForURL('**/all-files')
  } })
  await checkResidentTransition({ page, file, grant, label: 'Gallery remount', image: galleryImage, action: async () => {
    await page.getByRole('link', { name: 'Gallery', exact: true }).click()
    await page.waitForURL('**/gallery')
  } })
  for (let attempt = 0; attempt < 2; attempt++) {
    await checkResidentTransition({ page, file, grant, label: `Gallery reload ${attempt + 1}`, image: galleryImage,
      action: async () => { await page.reload() } })
  }
  console.log('OK: thumbnail grants, private local/direct reads, authorization and resident reuse')
}
