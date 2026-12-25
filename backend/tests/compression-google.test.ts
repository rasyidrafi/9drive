import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TestContext } from 'node:test'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const servicePath = require.resolve('../src/modules/google/google.service.js')
const service = { ...require(servicePath) }
require.cache[servicePath]!.exports = service
const drive = require('../src/modules/compression/google.js')
const file = { providerFileId: 'original', connectedAccount: { id: 'account' } }
const sessionUrl = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture'
const session = { id: 'planned', upload: sessionUrl, offset: '0', parts: [] }
const token = '"metadata-version"'
const mib = 1024 * 1024

function metadata(overrides: Record<string, unknown> = {}) {
  return { id: 'planned', title: '.9drive-compression-planned', fileSize: '7', mimeType: 'image/webp',
    md5Checksum: 'a'.repeat(32), etag: token, labels: { trashed: false }, parents: [{ id: 'myroot', isRoot: true }], ...overrides }
}
function fake(t: TestContext, handler: (url: URL, init: RequestInit, headers: Headers) => Promise<Response> | Response) {
  t.mock.method(service, 'getAuthedGoogleClient', async () => ({
    getRequestHeaders: async () => new Headers({ Authorization: 'Bearer fixture-token' }),
  }))
  t.mock.method(service, 'ensureGoogleAppFolder', async () => 'appFolder')
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input))
    assert.equal(url.protocol, 'https:')
    assert.ok(['www.googleapis.com', 'content.googleapis.com'].includes(url.hostname))
    assert.equal(init.redirect, 'error')
    const headers = new Headers(init.headers)
    assert.equal(headers.get('authorization'), 'Bearer fixture-token')
    return handler(url, init, headers)
  })
}
function incomplete(range?: string) {
  return new Response(null, { status: 308, headers: range ? { Range: range } : {} })
}

test('reserve a provider ID and create a root-only resumable upload', async t => {
  let created = 0
  fake(t, (url, init, headers) => {
    if (url.pathname.endsWith('/generateIds')) {
      assert.equal(url.searchParams.get('space'), 'drive')
      return Response.json({ ids: ['planned'] })
    }
    assert.equal(url.pathname, '/upload/drive/v3/files')
    assert.equal(init.method, 'POST')
    assert.equal(headers.get('x-upload-content-type'), 'image/webp')
    assert.equal(headers.get('x-upload-content-length'), '7')
    assert.deepEqual(JSON.parse(String(init.body)), { id: 'planned', name: '.9drive-compression-planned', mimeType: 'image/webp', parents: ['root'] })
    created++
    return new Response(null, { status: 200, headers: { Location: sessionUrl } })
  })
  assert.equal(await drive.planId(file, 'image/webp'), 'planned')
  assert.deepEqual(await drive.begin(file, 'planned', 7n, 'image/webp'), session)
  await assert.rejects(drive.begin(file, 'original', 7n, 'image/webp'), /invalid upload/)
  await assert.rejects(drive.begin(file, 'planned', 7n, 'image/png'), /MIME/)
  assert.equal(created, 1)
})

test('reject malicious or redirected session URLs without leaking credentials', async t => {
  let requests = 0
  let location = 'https://attacker.test/upload/drive/v3/files?uploadType=resumable&upload_id=secret'
  fake(t, () => { requests++; return new Response(null, { status: 200, headers: { Location: location } }) })
  await assert.rejects(drive.begin(file, 'planned', 7n, 'image/webp'), /invalid upload session/)
  for (const upload of [
    location,
    'http://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret',
    'https://www.googleapis.com.attacker.test/upload/drive/v3/files?uploadType=resumable&upload_id=secret',
    'https://x@www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret',
    'https://www.googleapis.com:444/upload/drive/v3/files?uploadType=resumable&upload_id=secret',
    'https://www.googleapis.com/upload/drive/v3/files/other?uploadType=resumable&upload_id=secret',
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=secret&upload_id=extra',
  ]) await assert.rejects(drive.append(file, { ...session, upload }, Buffer.alloc(7), 7n, 'image/webp'), /invalid upload session/)
  assert.equal(requests, 1)
  location = 'https://content.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=fixture'
  assert.equal((await drive.begin(file, 'planned', 7n, 'image/webp')).upload, location)
})

test('replays acknowledged chunks and recovers a lost final response by reserved ID', async t => {
  const size = 16 * mib + 7
  let received = 0
  let puts = 0
  fake(t, (url, init, headers) => {
    if (url.pathname === '/drive/v2/files/planned') return Response.json(metadata({ fileSize: String(size) }))
    const range = headers.get('content-range')!
    if (range.startsWith('bytes */')) return received === size ? Response.json({ id: 'planned' }) : incomplete(received ? `bytes=0-${received - 1}` : undefined)
    puts++
    assert.equal(range, `bytes ${received}-${received + Number(headers.get('content-length')) - 1}/${size}`)
    const bytes = init.body as Buffer
    assert.equal(bytes.length, Number(headers.get('content-length')))
    received += bytes.length
    if (received === size) throw new Error(`connection failed ${sessionUrl}`)
    return incomplete(`bytes=0-${received - 1}`)
  })
  const block = Buffer.alloc(16 * mib, 1)
  const first = await drive.append(file, session, block, BigInt(size), 'image/webp')
  assert.equal(first.offset, String(16 * mib))
  assert.equal((await drive.append(file, session, block, BigInt(size), 'image/webp')).offset, first.offset)
  assert.equal(puts, 1, 'replay queried Drive without uploading the same part')
  const last = await drive.append(file, first, Buffer.alloc(7, 2), BigInt(size), 'image/webp')
  assert.equal(last.offset, String(size))
  assert.equal(puts, 2)
})

test('partially accepted retries remain aligned and never acknowledge unsent data', async t => {
  const size = 32 * mib
  let sent = 0
  fake(t, (_url, _init, headers) => {
    if (headers.get('content-range')?.startsWith('bytes */')) return incomplete('bytes=0-0')
    sent = Number(headers.get('content-length'))
    assert.equal(sent % (256 * 1024), 0)
    assert.equal(headers.get('content-range'), `bytes 1-${sent}/${size}`)
    return incomplete(`bytes=0-${sent}`)
  })
  const next = await drive.append(file, session, Buffer.alloc(16 * mib), BigInt(size), 'video/mp4')
  assert.equal(next.offset, String(sent + 1))
  assert.ok(BigInt(next.offset) < 16n * BigInt(mib))
})

test('partial status can be acknowledged without sending an invalid short nonfinal chunk', async t => {
  let uploads = 0
  const accepted = 16 * mib - 3
  fake(t, (_url, _init, headers) => {
    if (headers.get('content-range')?.startsWith('bytes */')) return incomplete(`bytes=0-${accepted - 1}`)
    uploads++
    throw new Error('unexpected upload')
  })
  const result = await drive.append(file, session, Buffer.alloc(16 * mib), 32n * BigInt(mib), 'video/mp4')
  assert.equal(result.offset, String(accepted))
  assert.equal(uploads, 0)
})

test('network failures and invalid responses never reveal the resumable URL', async t => {
  fake(t, () => { throw new Error(`provider request ${sessionUrl}`) })
  await assert.rejects(drive.append(file, session, Buffer.alloc(7), 7n, 'image/webp'), (error: Error) => {
    assert.match(error.message, /request failed/)
    assert.ok(!error.message.includes('upload_id'))
    assert.ok(!error.message.includes('fixture-token'))
    return true
  })
})

test('invalid ranges, mismatched session progress and unverified completion fail closed', async t => {
  let response = incomplete('bytes=0-99')
  fake(t, (url) => url.pathname === '/drive/v2/files/planned' ? Response.json(metadata({ fileSize: '8' })) : response)
  await assert.rejects(drive.append(file, session, Buffer.alloc(7), 7n, 'image/webp'), /range/)
  response = incomplete('bytes=0-2')
  await assert.rejects(drive.append(file, { ...session, offset: '4' }, Buffer.alloc(3), 7n, 'image/webp'), /offset conflict/)
  response = new Response(null, { status: 404 })
  await assert.rejects(drive.append(file, session, Buffer.alloc(7), 7n, 'image/webp'), /completed upload not found/)
  await assert.rejects(drive.append(file, session, Buffer.alloc(6), 32n * BigInt(mib), 'video/mp4'), /invalid upload chunk/)
})

test('inspection returns v2 metadata validator and only 404 is missing', async t => {
  let status = 200
  let data: any = metadata()
  fake(t, () => status === 200 ? Response.json(data) : new Response(null, { status }))
  assert.deepEqual(await drive.inspect(file, 'planned'), { id: 'planned', size: 7n, mimeType: 'image/webp', checksum: 'a'.repeat(32), etag: token })
  status = 404
  assert.equal(await drive.inspect(file, 'planned'), null)
  status = 403
  await assert.rejects(drive.inspect(file, 'planned'), /403/)
  status = 200
  data = metadata({ etag: 'W/"weak"' })
  await assert.rejects(drive.inspect(file, 'planned'), /ETag/)
  data = metadata({ labels: { trashed: true } })
  await assert.rejects(drive.inspect(file, 'planned'), /metadata/)
})

test('range reads verify version before and after EOF and enforce exact bytes', async t => {
  let readCount = 0
  let secondEtag = token
  let mediaHeaders: HeadersInit = { 'Content-Range': 'bytes 2-4/7', 'Content-Length': '3' }
  let mediaBody = 'cde'
  fake(t, (url, _init, headers) => {
    if (url.pathname === '/drive/v2/files/planned') {
      readCount++
      return Response.json(metadata({ etag: readCount % 2 ? token : secondEtag }))
    }
    assert.equal(headers.get('range'), 'bytes=2-4')
    assert.equal(headers.get('accept-encoding'), 'identity')
    return new Response(mediaBody, { status: 206, headers: mediaHeaders })
  })
  const collect = async (stream: AsyncIterable<Buffer>) => {
    const buffers: Buffer[] = []
    for await (const chunk of stream) buffers.push(chunk)
    return Buffer.concat(buffers).toString()
  }
  assert.equal(await collect(await drive.read(file, 'planned', 2n, 4n, token)), 'cde')
  secondEtag = '"new-version"'
  await assert.rejects(collect(await drive.read(file, 'planned', 2n, 4n, token)), /changed during download/)
  secondEtag = token
  mediaHeaders = { 'Content-Range': 'bytes 1-3/7', 'Content-Length': '3' }
  await assert.rejects(drive.read(file, 'planned', 2n, 4n, token), /download range/)
  // The previous failed read did not perform an after-check.
  readCount++
  mediaHeaders = { 'Content-Range': 'bytes 2-4/7' }
  mediaBody = 'cd'
  await assert.rejects(collect(await drive.read(file, 'planned', 2n, 4n, token)), /incomplete download/)
})

test('a full-object read may accept 200, while an ignored partial range is rejected', async t => {
  fake(t, (url) => url.pathname === '/drive/v2/files/planned'
    ? Response.json(metadata()) : new Response('abcdefg', { status: 200, headers: { 'Content-Length': '7' } }))
  const stream = await drive.read(file, 'planned', 0n, 6n, token)
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.equal(Buffer.concat(chunks).toString(), 'abcdefg')
  await assert.rejects(drive.read(file, 'planned', 2n, 4n, token), /download range/)
})

test('a changed object never emits the complete advertised range', async t => {
  let checks = 0
  fake(t, (url) => url.pathname === '/drive/v2/files/planned'
    ? Response.json(metadata({ etag: ++checks === 1 ? token : '"changed"' }))
    : new Response('abcdefg', { status: 206, headers: { 'Content-Range': 'bytes 0-6/7', 'Content-Length': '7' } }))
  const stream = await drive.read(file, 'planned', 0n, 6n, token)
  const chunks: Buffer[] = []
  await assert.rejects(async () => { for await (const chunk of stream) chunks.push(chunk) }, /changed during download/)
  assert.equal(Buffer.concat(chunks).toString(), 'abcdef')
})

test('Drive conditional mutations are disabled by default, then use v2 If-Match', async t => {
  const original = process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
  t.after(() => { if (original === undefined) delete process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES; else process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES = original })
  delete process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
  let writes = 0
  let deletion = 204
  fake(t, (url, init, headers) => {
    if (!init.method) return Response.json(metadata())
    writes++
    assert.equal(url.pathname, '/drive/v2/files/planned')
    assert.equal(headers.get('if-match'), token)
    if (init.method === 'DELETE') return new Response(null, { status: deletion })
    assert.equal(init.method, 'PATCH')
    assert.equal(url.searchParams.get('addParents'), 'appFolder')
    assert.equal(url.searchParams.get('removeParents'), 'myroot')
    assert.deepEqual(JSON.parse(String(init.body)), { title: 'renamed.webp' })
    return Response.json({ id: 'planned' })
  })
  await assert.rejects(drive.remove(file, 'planned', token), /not verified/)
  await assert.rejects(drive.promote(file, 'planned', 'renamed.webp', token), /not verified/)
  assert.equal(writes, 0)
  process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES = 'true'
  // Publication already swapped the DB pointer to the staged output.
  await drive.promote({ ...file, providerFileId: 'planned' }, 'planned', 'renamed.webp', token)
  await drive.remove(file, 'planned', token)
  deletion = 404
  await drive.remove(file, 'planned', token)
  deletion = 412
  await assert.rejects(drive.remove(file, 'planned', token), /412/)
  for (const invalid of ['*', 'W/"weak"', '"a", "b"', '"x\r\ny"', '']) {
    await assert.rejects(drive.remove(file, 'planned', invalid), /ETag/)
  }
  assert.equal(writes, 4)
})

test('abort abandons only the incomplete session, never deletes a completed object', async t => {
  fake(t, () => { throw new Error('abort must not send a request') })
  await drive.abort(file, session)
  await drive.abort(file, { ...session, offset: '7' })
})
