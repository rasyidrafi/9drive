import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('signs HTTPS object GETs with secure attachment disposition, without fetching content', async () => {
  const { encryptText } = await import('../src/utils/crypto.js')
  const { prisma } = await import('../src/config/prisma.js')
  const { signedFileUrl } = await import('../src/modules/files/signed-file.js')
  const delegate = prisma.s3StorageConfig
  const original = delegate.findFirstOrThrow
  let accountStatus = 'connected'
  let accountProvider = 's3'
  Reflect.set(delegate, 'findFirstOrThrow', async ({ where }: { where: { connectedAccountId: string; userId: string; status: string; connectedAccount: { userId: string; provider: string; status: string } } }) => {
    assert.deepEqual(where, {
      connectedAccountId: 'account', userId: 'owner', status: 'active',
      connectedAccount: { userId: 'owner', provider: 's3', status: 'connected' },
    })
    if (accountStatus !== where.connectedAccount.status || accountProvider !== where.connectedAccount.provider) throw new Error('not found')
    return {
      bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
      accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'),
    }
  })
  onTestFinished(() => { Reflect.set(delegate, 'findFirstOrThrow', original) })
  const file = { provider: 's3', userId: 'owner', connectedAccountId: 'account', providerFileId: 'object', name: 'report.txt', mimeType: 'text/plain', connectedAccount: {} } as Parameters<typeof signedFileUrl>[0]
  const signed = new URL(await signedFileUrl(file, 'attachment'))
  assert.equal(signed.protocol, 'https:')
  assert.equal(signed.searchParams.get('X-Amz-Expires'), '60')
  const inline = new URL(await signedFileUrl({ ...file, mimeType: 'video/mp4' }, 'inline'))
  assert.equal(inline.searchParams.get('X-Amz-Expires'), '600')
  assert.match(signed.searchParams.get('response-content-disposition') ?? '', /^attachment;/)
  await assert.rejects(signedFileUrl({ ...file, provider: 'google_drive' }, 'attachment'), { code: 'DIRECT_DOWNLOAD_UNSUPPORTED' })
  accountStatus = 'disconnected'
  await assert.rejects(signedFileUrl(file, 'attachment'), { code: 'DIRECT_DOWNLOAD_UNAVAILABLE' })
  accountStatus = 'connected'
  accountProvider = 'google_drive'
  await assert.rejects(signedFileUrl(file, 'attachment'), { code: 'DIRECT_DOWNLOAD_UNAVAILABLE' })
})
