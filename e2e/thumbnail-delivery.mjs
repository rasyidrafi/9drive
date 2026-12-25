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
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
  })

  // Versioned delivery through the nginx proxy is privately revalidatable.
  const first = await get(versioned, owner)
  assert.equal(first.status, 200)
  const bytes = Buffer.from(await first.arrayBuffer())
  assertWebp(bytes)
  const etag = first.headers.get('etag')
  assert.match(etag ?? '', /^"[^"]+"$/)
  const cache = first.headers.get('cache-control') ?? ''
  assert.match(cache, /private/i)
  assert.match(cache, /no-cache|must-revalidate|max-age=0/i)
  assert.doesNotMatch(cache, /public|no-store/i)
  assert.match(first.headers.get('vary') ?? '', /Authorization/i)

  const revalidated = await get(versioned, owner, { 'If-None-Match': etag })
  assert.equal(revalidated.status, 304)
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0)

  // Authorization precedes conditional handling: denied callers never get 304.
  for (const [token, expected] of [[null, 401], [other, 404]]) {
    const denied = await get(versioned, token, { 'If-None-Match': etag })
    assert.equal(denied.status, expected)
    assert.match(denied.headers.get('cache-control') ?? '', /no-store/i)
    await denied.arrayBuffer()
  }

  // Unversioned delivery stays no-store and never revalidates.
  const plain = await get(unversioned, owner, { 'If-None-Match': etag })
  assert.equal(plain.status, 200)
  assert.ok(bytes.equals(Buffer.from(await plain.arrayBuffer())))
  const plainCache = plain.headers.get('cache-control') ?? ''
  assert.match(plainCache, /private/i)
  assert.match(plainCache, /no-store/i)
  assert.doesNotMatch(plainCache, /public/i)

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
  // Playwright request routing used by the multipart smoke disables Chromium's
  // HTTP cache. Use a separate, non-intercepted context with the same session.
  // CDP exposes the wire 304 even though fetch resolves with a merged 200.
  const context = await page.context().browser().newContext({ storageState: await page.context().storageState() })
  try {
    const fresh = await context.newPage()
    const cdp = await context.newCDPSession(fresh)
    await cdp.send('Network.enable')
    const ids = new Set()
    const statuses = new Map()
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      if (request.url === `${origin}/api${versioned}`) ids.add(requestId)
    })
    cdp.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => statuses.set(requestId, statusCode))
    const img = fresh.locator(`article[data-gallery-item="${file.id}"] .private-thumbnail[data-ready="true"] img`)
    await fresh.goto(`${origin}/gallery`)
    await img.waitFor()
    await fresh.reload()
    await img.waitFor()
    assert.deepEqual([...ids].map(id => statuses.get(id)), [200, 304], 'Chromium must privately revalidate on reload')
    assert.ok(await img.evaluate(node => node.complete && node.naturalWidth > 0))
  } finally {
    await context.close()
  }
  console.log('OK: proxied 200/304 auth, no-store fallback and resident thumbnail remount reuse')
}
