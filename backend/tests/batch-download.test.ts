import assert from 'node:assert/strict'
import { once } from 'node:events'
import { PassThrough, Readable } from 'node:stream'
import { test } from 'node:test'
import { inflateRawSync } from 'node:zlib'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const googlePath = require.resolve('../src/modules/google/google.service.js')
const googleService = { ...require(googlePath) }
require.cache[googlePath]!.exports = googleService
const s3Path = require.resolve('../src/modules/s3/s3.service.js')
const s3Service = { ...require(s3Path) }
require.cache[s3Path]!.exports = s3Service

// Read entry names and bodies using the central directory (the streamed local
// headers do not contain sizes). The final directory must actually exist.
function readZip(zip: Buffer) {
  const end = zip.length - 22
  assert.equal(zip.readUInt32LE(end), 0x06054b50)
  let entry = zip.readUInt32LE(end + 16)
  return Array.from({ length: zip.readUInt16LE(end + 10) }, () => {
    assert.equal(zip.readUInt32LE(entry), 0x02014b50)
    const local = zip.readUInt32LE(entry + 42)
    assert.equal(zip.readUInt32LE(local), 0x04034b50)
    const data = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const nameLength = zip.readUInt16LE(entry + 28)
    const name = zip.toString('utf8', entry + 46, entry + 46 + nameLength)
    const body = inflateRawSync(zip.subarray(data, data + zip.readUInt32LE(entry + 20)))
    entry += 46 + nameLength + zip.readUInt16LE(entry + 30) + zip.readUInt16LE(entry + 32)
    return [name, body.toString()]
  })
}

test('batch ZIP is complete or fails explicitly', { timeout: 15_000 }, async t => {
  const { prisma } = await import('../src/config/prisma.js')
  const { signAccessToken } = await import('../src/utils/jwt.js')
  const { fileRouter } = await import('../src/modules/files/file.routes.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
  const googleFile = {
    id: 'a', name: 'document', provider: 'google_drive', providerFileId: 'a',
    mimeType: 'application/vnd.google-apps.document', connectedAccount: {},
  }
  const s3File = { id: 'b', name: 'object', provider: 's3', providerFileId: 'b', connectedAccountId: 'account' }
  let rows: (typeof googleFile | typeof s3File)[] = [googleFile, s3File]
  let googleStatus = 200
  let googleBody: string | null = 'exported document'
  let googleGate: Promise<void> | undefined
  let s3Body: Readable | undefined
  const providerCalls: string[] = []
  const nativeFetch = globalThis.fetch
  const replace = (obj: object, key: string, fn: Function) => {
    const previous = Reflect.get(obj, key)
    Reflect.set(obj, key, fn)
    t.after(() => { Reflect.set(obj, key, previous) })
  }
  replace(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))
  replace(prisma.file, 'findMany', async ({ where }: any) => {
    assert.equal(where.userId, 'owner')
    assert.equal(where.status, 'active')
    assert.equal(where.id.in.length, new Set(where.id.in).size)
    return rows.filter(row => where.id.in.includes(row.id))
  })
  t.mock.method(googleService, 'getAuthedGoogleClient', async () => ({ getRequestHeaders: async () => ({}) }))
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (!url.startsWith('https://www.googleapis.com/')) return nativeFetch(url, init)
    providerCalls.push('google')
    assert.match(url, /\/files\/a\/export\?mimeType=/)
    await googleGate
    return new Response(googleBody, { status: googleStatus })
  })
  t.mock.method(s3Service, 'getS3ConfigForAccount', async () => ({ bucket: 'bucket' }))
  t.mock.method(s3Service, 'createS3Client', () => ({ send: async () => {
    providerCalls.push('s3')
    return { Body: s3Body }
  } }))

  const server = express().use(express.json()).use('/files', fileRouter).use(errorMiddleware).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close(); server.closeAllConnections() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const download = (fileIds = ['a', 'b']) => nativeFetch(`http://127.0.0.1:${address.port}/files/batch-download`, {
    method: 'POST', body: JSON.stringify({ fileIds }), signal: AbortSignal.timeout(3_000),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${signAccessToken({ sub: 'owner', sid: 'session' })}` },
  })
  async function expectFailure(response: Response, status: number, code: string) {
    assert.equal(response.status, status)
    assert.match(response.headers.get('content-type') ?? '', /^application\/json/)
    assert.equal(response.headers.get('content-disposition'), null)
    assert.equal((await response.json() as { code: string }).code, code)
  }

  await t.test('missing authorized row prevents any provider reads', async () => {
    rows = [googleFile]
    await expectFailure(await download(), 404, 'FILES_NOT_FOUND')
    assert.deepEqual(providerCalls, [])
  })

  await t.test('distinct IDs yield all entries, including Google exports and S3 objects', async () => {
    rows = [googleFile, s3File]
    s3Body = Readable.from([Buffer.from('stored object')])
    const response = await download(['a', 'b', 'a'])
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/zip')
    assert.deepEqual(readZip(Buffer.from(await response.arrayBuffer())), [['document.pdf', 'exported document'], ['object', 'stored object']])
  })

  await t.test('first Google failure returns JSON and does not open later bodies', async () => {
    providerCalls.length = 0
    googleStatus = 503
    await expectFailure(await download(), 502, 'ZIP_DOWNLOAD_FAILED')
    assert.deepEqual(providerCalls, ['google'])
    googleStatus = 200
  })

  await t.test('missing first body from either provider returns JSON', async () => {
    googleBody = null
    await expectFailure(await download(['a']), 502, 'ZIP_DOWNLOAD_FAILED')
    googleBody = 'exported document'
    s3Body = undefined
    await expectFailure(await download(['b']), 502, 'ZIP_DOWNLOAD_FAILED')
  })

  await t.test('late Google failure aborts the response instead of returning a partial ZIP', async () => {
    rows = [s3File, googleFile]
    s3Body = Readable.from([Buffer.from('stored object')])
    googleStatus = 503
    const gate = Promise.withResolvers<void>()
    googleGate = gate.promise
    try {
      const response = await download()
      assert.equal(response.status, 200)
      gate.resolve()
      await assert.rejects(response.arrayBuffer(), { name: 'TypeError' })
    } finally {
      gate.resolve()
      googleGate = undefined
      googleStatus = 200
    }
  })

  await t.test('an opened body that emits an error aborts the response', async () => {
    rows = [googleFile, s3File]
    const broken = new PassThrough()
    s3Body = broken
    const [response] = await Promise.all([download(), once(broken, 'resume')])
    assert.equal(response.status, 200)
    broken.destroy(new Error('provider connection lost'))
    await assert.rejects(response.arrayBuffer(), { name: 'TypeError' })
  })
})
