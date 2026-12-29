import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { ListPartsCommand, S3Client } from '@aws-sdk/client-s3'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('direct sign and acknowledgement validate provider parts and replay without relaying media', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { signUploadPart, acknowledgeUploadPart } = await import('../src/modules/uploads/upload-route-direct.js')
  const session = { id: 'upload', userId: 'owner', targetConnectedAccountId: 'account',
    status: 's3_multipart', sizeBytes: 12n, s3Offset: 0n, s3PartSize: 8, s3UploadId: 'provider-upload',
    s3Parts: { key: 'key', etags: [] as string[], checksums: [] as string[] }, s3UpdatedAt: new Date(), cancelRequestedAt: null }
  const config = { connectedAccountId: 'account', bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test') }
  const replacements: Array<[object, string, unknown]> = []
  function replace(object: object, key: string, value: unknown) {
    replacements.push([object, key, Reflect.get(object, key)])
    Reflect.set(object, key, value)
  }
  onTestFinished(() => { for (const [object, key, value] of replacements.reverse()) Reflect.set(object, key, value) })
  replace(prisma.uploadSession, 'findFirst', async ({ where }: any) => where.userId === session.userId ? { ...session } : null)
  let connected = true
  replace(prisma.connectedAccount, 'findFirst', async ({ where }: any) => connected && where.id === 'account' && where.userId === 'owner' && where.status === 'connected' ? { id: 'account' } : null)
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', async ({ where }: any) => {
    assert.equal(where.userId, 'owner'); assert.equal(where.status, 'active'); return config
  })
  replace(prisma.uploadSession, 'updateMany', async ({ where, data }: any) => {
    if (where.status !== session.status || where.s3Offset !== session.s3Offset || where.s3UpdatedAt?.getTime() !== session.s3UpdatedAt.getTime()) return { count: 0 }
    Object.assign(session, data)
    return { count: 1 }
  })
  const checksum = 'a'.repeat(64)
  let providerChecksum = Buffer.from(checksum, 'hex').toString('base64')
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: any) => {
    assert.ok(command instanceof ListPartsCommand)
    assert.ok(!('Body' in command.input))
    return { Parts: [{ PartNumber: 1, Size: 8, ChecksumSHA256: providerChecksum, ETag: 'etag' }] } as never
  })
  onTestFinished(() => send.mockRestore())
  let result: any
  const response = { json(value: unknown) { result = value; return this } }
  const request = (offset: number, bytes: number, sha256 = checksum) => ({ params: { id: 'upload' }, user: { id: 'owner', sessionId: 'auth' }, body: { offset, bytes, sha256 } })
  await signUploadPart(request(0, 8) as never, response as never)
  const signed = new URL(result.url)
  assert.equal(signed.protocol, 'https:')
  assert.match(signed.searchParams.get('X-Amz-SignedHeaders')!, /content-length/)
  assert.equal(result.headers['x-amz-checksum-sha256'], providerChecksum)
  providerChecksum = 'incorrect'
  await assert.rejects(acknowledgeUploadPart(request(0, 8) as never, response as never), { code: 'UPLOAD_PART_MISMATCH' })
  assert.equal(session.s3Offset, 0n)
  providerChecksum = Buffer.from(checksum, 'hex').toString('base64')
  await acknowledgeUploadPart(request(0, 8) as never, response as never)
  assert.equal(result.offset, '8')
  await acknowledgeUploadPart(request(0, 8) as never, response as never)
  assert.equal(result.offset, '8')
  await assert.rejects(acknowledgeUploadPart(request(0, 8, 'b'.repeat(64)) as never, response as never), { code: 'UPLOAD_OFFSET_MISMATCH' })
  await signUploadPart(request(8, 4) as never, response as never)
  assert.equal(new URL(result.url).searchParams.get('partNumber'), '2')
  connected = false
  await assert.rejects(signUploadPart(request(8, 4) as never, response as never), { code: 'ACCOUNT_DISCONNECTED' })
  connected = true
  session.cancelRequestedAt = new Date() as never
  await assert.rejects(signUploadPart(request(8, 4) as never, response as never), { code: 'UPLOAD_SESSION_BUSY' })
  session.cancelRequestedAt = null
  session.s3Parts = { key: 'key', etags: ['legacy'] } as never
  await assert.rejects(signUploadPart(request(8, 4) as never, response as never), { code: 'UPLOAD_SESSION_EXPIRED' })
  const foreign = { ...request(8, 4), user: { id: 'other', sessionId: 'auth' } }
  await assert.rejects(signUploadPart(foreign as never, response as never), { code: 'UPLOAD_SESSION_EXPIRED' })
  session.sizeBytes = 3n
  session.s3Offset = 0n
  session.s3Parts = { key: 'key', etags: [], checksums: [] }
  await signUploadPart(request(0, 3) as never, response as never)
  assert.equal(new URL(result.url).searchParams.get('partNumber'), '1')
})
