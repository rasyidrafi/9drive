import { GetObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { File, Prisma } from '@prisma/client'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'
import { test, type TestContext } from 'node:test'
import sharp from 'sharp'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const googlePath = require.resolve('../src/modules/google/google.service.js')
const googleService = { ...require(googlePath) } as typeof import('../src/modules/google/google.service.js')
require.cache[googlePath]!.exports = googleService
const { verifyFileContent } = require('../src/modules/uploads/content-verification.js') as typeof import('../src/modules/uploads/content-verification.js')

const bytes = Buffer.from('stored bytes')
const sizing = BigInt(bytes.length)
const etag = '"object-etag"'
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

function file(overrides: Partial<File> = {}): File {
  return {
    id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: 'object',
    status: 'active', deletedAt: null, sizeBytes: sizing, mimeType: 'application/octet-stream', checksum: null,
    compressedVersion: null, contentSha256: null, pendingSha256: '0'.repeat(64),
    originalSha256: null, originalSizeBytes: null, visualHash: null,
    ...overrides,
  } as File
}

function replaceMethod(t: TestContext, options: { model: object; name: string; fn: unknown }) {
  const { model, name, fn } = options
  const original: unknown = Reflect.get(model, name)
  Reflect.set(model, name, fn)
  t.after(() => { Reflect.set(model, name, original) })
}

function mockDatabase(t: TestContext, source: File | null) {
  const reads: Prisma.FileFindFirstArgs[] = []
  const writes: Prisma.FileUpdateManyArgs[] = []
  replaceMethod(t, { model: prisma.file, name: 'findFirst', fn: async (args: Prisma.FileFindFirstArgs) => {
    reads.push(args)
    if (!source) return null
    return { ...source, connectedAccount: {
      id: source.connectedAccountId, userId: source.userId, status: 'connected', provider: source.provider,
    } }
  } })
  replaceMethod(t, { model: prisma.file, name: 'updateMany', fn: async (args: Prisma.FileUpdateManyArgs) => {
    writes.push(args)
    return { count: 1 }
  } })
  return { reads, writes }
}

type S3Fixture = { size?: number; afterEtag?: string; responseEtag?: string; body?: Readable; mimeType?: string }

function mockS3(t: TestContext, { size = bytes.length, afterEtag = etag, responseEtag = etag,
  body = Readable.from([bytes.subarray(0, 3), bytes.subarray(3)]), mimeType = 'application/octet-stream' }: S3Fixture = {}) {
  replaceMethod(t, { model: prisma.s3StorageConfig, name: 'findFirstOrThrow', fn: async () => ({
    bucket: 'bucket', region: 'us-east-1', endpoint: null, forcePathStyle: false,
    accessKeyIdEncrypted: encryptText('fixture-access-key'), secretAccessKeyEncrypted: encryptText('fixture-secret-key'),
  }) })
  const calls: string[] = []
  const request = t.mock.method(S3Client.prototype, 'send', async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      calls.push('HEAD')
      return { ContentLength: size, ContentType: mimeType, ETag: calls.length === 1 ? etag : afterEtag,
        $metadata: { httpStatusCode: 200 } }
    }
    assert.ok(command instanceof GetObjectCommand)
    calls.push('GET')
    assert.equal(command.input.IfMatch, etag)
    assert.equal(command.input.Range, undefined)
    return { Body: body, ContentLength: size, ETag: responseEtag, $metadata: { httpStatusCode: 200 } }
  })
  return { calls, request }
}

test('hashes stored S3 bytes, clears an incorrect claim and fences publication to the owner and version', async t => {
  const source = file()
  const { calls } = mockS3(t)
  const { reads, writes } = mockDatabase(t, source)
  await verifyFileContent(source, new AbortController().signal)
  assert.deepEqual(calls, ['HEAD', 'GET', 'HEAD'])
  assert.deepEqual(writes, [{ where: reads[0].where, data: {
    contentSha256: sha256(bytes), originalSha256: sha256(bytes), originalSizeBytes: sizing,
    pendingSha256: null, verifyAfter: null, visualHash: null,
  } }])
  assert.equal(writes[0].where?.userId, 'owner')
  assert.equal(writes[0].where?.status, 'active')
  assert.equal(writes[0].where?.deletedAt, null)
  assert.equal(writes[0].where?.providerFileId, source.providerFileId)
  assert.equal(writes[0].where?.compressedVersion, null)
  assert.equal(writes[0].where?.pendingSha256, source.pendingSha256)
})

test('verifies a zero-byte object without changing original fields on a compressed row', async t => {
  const source = file({ compressedVersion: 'a'.repeat(64), originalSha256: 'b'.repeat(64), originalSizeBytes: 30n, sizeBytes: 0n })
  mockS3(t, { size: 0, body: Readable.from([]) })
  const { writes } = mockDatabase(t, source)
  await verifyFileContent(source, new AbortController().signal)
  assert.deepEqual(writes[0].data, { contentSha256: sha256(Buffer.alloc(0)), pendingSha256: null, verifyAfter: null, visualHash: null })
})

test('does not read the provider after the active owner/version snapshot is lost', async t => {
  const { request } = mockS3(t)
  const { writes } = mockDatabase(t, null)
  await verifyFileContent(file(), new AbortController().signal)
  assert.equal(request.mock.callCount(), 0)
  assert.equal(writes.length, 0)
})

const badS3Reads: Record<string, () => S3Fixture> = {
  'changed HEAD validator': () => ({ afterEtag: '"changed"' }),
  'GET validator mismatch': () => ({ responseEtag: '"unexpected"' }),
  'short body': () => ({ body: Readable.from([bytes.subarray(1)]) }),
  'long body': () => ({ body: Readable.from([bytes, bytes]) }),
}

for (const [label, fixture] of Object.entries(badS3Reads)) {
  test(`does not publish a hash for S3 ${label}`, async t => {
    const source = file()
    mockS3(t, fixture())
    const { writes } = mockDatabase(t, source)
    await assert.rejects(verifyFileContent(source, new AbortController().signal), /could not be verified/)
    assert.equal(writes.length, 0)
  })
}

test('aborts a stalled stream without publishing and destroys the upstream body', async t => {
  const source = file()
  const started = Promise.withResolvers<void>()
  const stalled = new Readable({ read() { started.resolve() } })
  mockS3(t, { body: stalled })
  const { writes } = mockDatabase(t, source)
  const controller = new AbortController()
  const pending = verifyFileContent(source, controller.signal)
  await started.promise
  controller.abort(new Error('verification cancelled'))
  await assert.rejects(pending, /verification cancelled/)
  assert.equal(stalled.destroyed, true)
  assert.equal(writes.length, 0)
})

test('hashes Drive media rather than metadata and rejects a same-size mismatching stream', async t => {
  const checksum = createHash('md5').update(bytes).digest('hex')
  const source = file({ provider: 'google_drive', checksum })
  const { writes } = mockDatabase(t, source)
  t.mock.method(googleService, 'getAuthedGoogleClient', async () => ({ getRequestHeaders: async () => new Headers() }))
  let media = bytes
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (value: string, init?: RequestInit) => {
    const url = new URL(value)
    assert.equal(init?.redirect, 'error')
    if (url.searchParams.get('alt') === 'media') {
      calls.push('media')
      assert.equal(new Headers(init?.headers).get('accept-encoding'), 'identity')
      return new Response(new Uint8Array(media), { headers: { etag: '"media-etag"' } })
    }
    calls.push('metadata')
    return Response.json({ id: source.providerFileId, title: 'name', fileSize: String(sizing),
      mimeType: source.mimeType, etag, md5Checksum: checksum, parents: [] })
  })
  await verifyFileContent(source, new AbortController().signal)
  assert.deepEqual(calls, ['metadata', 'media', 'metadata'])
  assert.equal(writes[0].data.contentSha256, sha256(bytes))
  media = Buffer.alloc(bytes.length)
  await assert.rejects(verifyFileContent(source, new AbortController().signal), /could not be verified/)
  assert.equal(writes.length, 1)
})

test('stores row-major left-greater-than-right dHash with the first comparison as the MSB', async t => {
  const pixels = Buffer.alloc(9 * 8 * 3)
  pixels.fill(255, 0, 3)
  pixels.fill(255, (9 * 8 - 2) * 3, (9 * 8 - 1) * 3)
  const png = await sharp(pixels, { raw: { width: 9, height: 8, channels: 3 } }).png().toBuffer()
  const source = file({ mimeType: 'image/png', sizeBytes: BigInt(png.length) })
  mockS3(t, { size: png.length, body: Readable.from([png]), mimeType: 'image/png' })
  const { writes } = mockDatabase(t, source)
  await verifyFileContent(source, new AbortController().signal)
  assert.equal(writes[0].data.visualHash, '8000000000000001')
})
