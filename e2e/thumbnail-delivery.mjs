import { fetchStorageRedirect } from './direct-storage.mjs'
import assert from 'node:assert/strict'

function thumbnailPath(fileId, version) {
  const base = `/files/${encodeURIComponent(fileId)}/thumbnail`
  return version === undefined ? base : `${base}?v=${encodeURIComponent(version)}`
}

function assertWebp(bytes) {
  assert.ok(bytes.length > 20)
  assert.equal(bytes.subarray(0, 4).toString(), 'RIFF')
  assert.equal(bytes.subarray(8, 12).toString(), 'WEBP')
}

export async function checkThumbnailDelivery({ page, origin, owner, other, file }) {
  const version = file.thumbnailVersion
  assert.equal(typeof version, 'string')
  assert.ok(version.length > 0)
  const versioned = thumbnailPath(file.id, version)
  const unversioned = thumbnailPath(file.id)
  const get = (path, token, headers = {}) => fetch(`${origin}/api${path}`, {
    redirect: 'manual',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  })

  const first = await fetchStorageRedirect(await get(versioned, owner))
  const bytes = Buffer.from(await first.arrayBuffer())
  assertWebp(bytes)
  const etag = first.headers.get('etag')
  assert.match(etag ?? '', /^"[^"]+"$/)
  for (const path of [versioned, unversioned]) {
    const response = await get(path, owner, { 'If-None-Match': etag })
    const object = await fetchStorageRedirect(response)
    assert.ok(bytes.equals(Buffer.from(await object.arrayBuffer())))
  }
  for (const [token, expected] of [[null, 401], [other, 404]]) {
    const denied = await get(versioned, token, { 'If-None-Match': etag })
    assert.equal(denied.status, expected)
    assert.equal(denied.headers.get('location'), null)
    assert.match(denied.headers.get('cache-control') ?? '', /no-store/i)
    await denied.arrayBuffer()
  }

  const stale = await get(thumbnailPath(file.id, 'stale'), owner, { 'If-None-Match': etag })
  assert.equal(stale.status, 409)
  await stale.arrayBuffer()

  // Resident Gallery/Files remounts reuse the in-memory object URL.
  const thumbnailRequests = []
  const onRequest = request => {
    const url = new URL(request.url())
    if (url.pathname === `/api/files/${encodeURIComponent(file.id)}/thumbnail`) thumbnailRequests.push(url.search)
  }
  page.on('request', onRequest)
  const tileImage = page.locator(`article[data-gallery-item="${file.id}"] .private-thumbnail[data-ready="true"] img`)
  try {
    await tileImage.waitFor()
    assert.equal(thumbnailRequests.length, 0)

    await page.getByRole('link', { name: 'My drive', exact: true }).click()
    await page.waitForURL('**/all-files')
    await page.locator('.folio-item').filter({ hasText: 'sample.png' })
      .locator('.private-thumbnail[data-ready="true"] img').waitFor()
    assert.equal(thumbnailRequests.length, 0, 'Files remount must not refetch a resident thumbnail')

    const galleryLoaded = page.waitForResponse(response =>
      new URL(response.url()).pathname === '/api/gallery' && response.request().method() === 'GET')
    await page.getByRole('link', { name: 'Gallery', exact: true }).click()
    await page.waitForURL('**/gallery')
    await galleryLoaded
    await page.locator(`article[data-gallery-item="${file.id}"] .private-thumbnail[data-ready="true"] img`).waitFor()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(thumbnailRequests.length, 0, 'Gallery remount must not refetch a resident thumbnail')
  } finally {
    page.off('request', onRequest)
  }
  // A fresh app session must renew authorization before another direct GET.
  const statuses = []
  const observe = response => {
    if (response.url() === `${origin}/api${versioned}`) statuses.push(response.status())
  }
  page.on('response', observe)
  try {
    for (let i = 0; i < 2; i++) {
      await page.reload()
      await tileImage.waitFor()
      assert.ok(await tileImage.evaluate(node => node.complete && node.naturalWidth > 0))
    }
    assert.deepEqual(statuses, [302, 302])
  } finally {
    page.off('response', observe)
  }
  console.log('OK: thumbnail redirects require authorization, browser reuses resident images')
}
