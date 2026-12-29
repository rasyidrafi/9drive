import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function signedUrl(value) {
  const url = new URL(value)
  assert.ok(url.origin === 'https://s3:5000', 'request must stay on the isolated HTTPS storage service')
  assert.ok(!url.username && !url.password, 'storage URL must not contain credentials')
  assert.ok(url.searchParams.has('X-Amz-Signature'), 'storage URL must be signed')
  return url
}

export async function uploadDirect({ call, token, fileName, mimeType, bytes }) {
  const { sessionId, provider, partSize } = await call('/uploads/resumable/init', token, {
    fileName, mimeType, sizeBytes: String(bytes.length), sha256: hash(bytes), allowDuplicate: true,
  }, 201)
  assert.equal(provider, 's3')
  assert.ok(Number.isSafeInteger(partSize) && partSize > 0)
  let result
  for (let offset = 0; offset < bytes.length; offset += partSize) {
    const part = bytes.subarray(offset, Math.min(offset + partSize, bytes.length))
    const input = { offset, bytes: part.length, sha256: hash(part) }
    const signed = await call(`/uploads/resumable/part/${sessionId}`, token, input)
    const response = await fetch(signedUrl(signed.url), { method: 'PUT', headers: signed.headers, body: part, redirect: 'error' })
    assert.ok(response.ok, `storage PUT failed: HTTP ${response.status}`)
    result = await call(`/uploads/resumable/ack/${sessionId}`, token, input)
    assert.equal(Number(result.offset), offset + part.length)
  }
  assert.equal(result?.status, 'completed')
  const { files } = await call(`/files?q=${encodeURIComponent(fileName)}`, token)
  const file = files.find(item => item.name === fileName)
  assert.ok(file?.id, 'upload returned no file')
  return file.id
}

export async function downloadDirect(url, token) {
  const redirect = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: 'manual' })
  return fetchStorageRedirect(redirect)
}

export async function fetchStorageRedirect(redirect, headers = {}) {
  assert.equal(redirect.status, 302, 'expected a temporary redirect to storage')
  assert.match(redirect.headers.get('cache-control') ?? '', /no-store/)
  const location = redirect.headers.get('location')
  assert.ok(location, 'storage redirect needs a location')
  const range = new Headers(headers).get('Range')
  return fetch(signedUrl(location), { headers: range ? { Range: range } : {},
    credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(30_000) })
}

export async function readPreviewTickets(response) {
  assert.equal(response.headers.get('content-type')?.split(';')[0], 'application/json')
  const message = await response.text()
  assert.ok(message.length < 64 * 1024)
  const payload = JSON.parse(message)
  assert.deepEqual(Object.keys(payload), ['frames'])
  assert.ok(Array.isArray(payload.frames) && payload.frames.length >= 1 && payload.frames.length <= 12)
  let total = 0
  const frames = []
  for (const { url, mimeType, bytes, sha256 } of payload.frames) {
    assert.equal(mimeType, 'image/webp')
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0 && bytes <= 2 * 1024 * 1024)
    total += bytes
    assert.ok(total <= 8_912_896)
    const issued = signedUrl(url)
    assert.ok(issued.pathname.includes('/.9drive-private/'))
    const direct = await fetch(issued, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(30_000) })
    assert.equal(direct.status, 200)
    assert.equal(Number(direct.headers.get('content-length')), bytes)
    const frame = Buffer.from(await direct.arrayBuffer())
    assert.equal(frame.length, bytes)
    assert.ok(hash(frame) === sha256)
    assert.equal(frame.toString('ascii', 0, 4), 'RIFF')
    assert.equal(frame.toString('ascii', 8, 12), 'WEBP')
    assert.ok(!frame.includes('EXIF') && !frame.includes('XMP '))
    frames.push(frame)
  }
  return frames.length === 1 ? frames[0] : frames
}
