import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('public share download revalidates capability on every direct URL request', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { publicRouter } = await import('../src/modules/public/public.routes.js')
  const oldFind = prisma.fileShare.findFirst
  const oldConfig = prisma.s3StorageConfig.findFirstOrThrow
  let active = true
  Reflect.set(prisma.fileShare, 'findFirst', async ({ where }: any) => {
    assert.equal(where.enabled, true)
    assert.equal(where.user.status, 'active')
    assert.equal(where.file.connectedAccount.status, 'connected')
    assert.ok(where.OR[1].expiresAt.gt instanceof Date)
    return active ? { file: { id: 'file', userId: 'owner', status: 'active', deletedAt: null, provider: 's3', connectedAccountId: 'account',
      providerFileId: 'object', name: 'file.txt', mimeType: 'text/plain', connectedAccount: {} } } : null
  })
  Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', async () => ({
    bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
    accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test'),
  }))
  onTestFinished(() => { Reflect.set(prisma.fileShare, 'findFirst', oldFind); Reflect.set(prisma.s3StorageConfig, 'findFirstOrThrow', oldConfig) })
  const route = publicRouter.stack.find((layer) => layer.route?.path === '/files/:token/download')?.route
  assert.ok(route)
  const handler = route.stack[0].handle
  const call = async () => {
    let location: string | undefined
    const res = {
      status(code: number) { assert.equal(code, 302); return res },
      set(key: string, value: string) { if (key === 'Location') location = value; return res },
      end: () => location,
    }
    return await handler({ params: { token: 'capability' }, headers: {} } as any, res as any, () => {})
  }
  const url = new URL(await call() as unknown as string)
  assert.equal(url.searchParams.get('X-Amz-Expires'), '60')
  active = false
  await assert.rejects(call(), { code: 'SHARED_FILE_NOT_FOUND' })
})
