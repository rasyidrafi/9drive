import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

test('direct upload selection queries only connected S3 accounts', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { selectAccount } = await import('../src/modules/uploads/upload-route-account.js')
  const findFirst = prisma.connectedAccount.findFirst
  let unsupported = false
  let fallback: unknown
  onTestFinished(() => { Reflect.set(prisma.connectedAccount, 'findFirst', findFirst) })
  Reflect.set(prisma.connectedAccount, 'findFirst', async (query: { where: unknown }) => {
    fallback = query.where
    return unsupported ? { id: 'target' } : null
  })
  const original = prisma.connectedAccount.findMany
  onTestFinished(() => { Reflect.set(prisma.connectedAccount, 'findMany', original) })
  let where: unknown
  Reflect.set(prisma.connectedAccount, 'findMany', async (query: { where: unknown }) => {
    where = query.where
    return []
  })
  assert.equal(await selectAccount({ userId: 'owner', sizeBytes: 1n }), null)
  assert.deepEqual(where, { userId: 'owner', provider: 's3', status: 'connected' })
  assert.equal(await selectAccount({ userId: 'owner', sizeBytes: 1n, targetAccountId: 'target' }), null)
  assert.deepEqual(where, { userId: 'owner', provider: 's3', status: 'connected', id: 'target' })
  unsupported = true
  await assert.rejects(selectAccount({ userId: 'owner', sizeBytes: 1n, targetAccountId: 'target' }), { code: 'UPLOAD_PROVIDER_UNSUPPORTED' })
  assert.deepEqual(fallback, { userId: 'owner', status: 'connected', provider: { not: 's3' }, id: 'target' })
  await assert.rejects(selectAccount({ userId: 'owner', sizeBytes: 1n }), { code: 'UPLOAD_PROVIDER_UNSUPPORTED' })
})

test('capped routing never scans Filen or reads its audit snapshot', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { selectAccount } = await import('../src/modules/uploads/upload-route-account.js')
  const account = {
    id: 'target', provider: 's3', createdAt: new Date(),
    storageAccount: { totalBytes: 100n, availableBytes: 0n, lastSyncedAt: new Date(0) },
    s3StorageConfig: { status: 'active', quotaBytes: 100n },
  }
  let reads = 0
  let bytes = '100'
  const stub = (delegate: object, name: string, replacement: (...args: never[]) => Promise<unknown>) => {
    const original = Reflect.get(delegate, name)
    onTestFinished(() => { Reflect.set(delegate, name, original) })
    Reflect.set(delegate, name, replacement)
  }
  stub(prisma.connectedAccount, 'findMany', async () => { reads++; return [account] })
  stub(prisma, '$queryRaw', async () => [{ accountId: 'target', bytes }])
  stub(prisma.s3StorageConfig, 'findFirstOrThrow', async () => assert.fail('routing must not load provider credentials'))
  const options = { userId: 'owner', sizeBytes: 1n, targetAccountId: account.id }
  assert.equal(await selectAccount(options), null)
  assert.equal(reads, 1)
  bytes = '99'
  assert.equal((await selectAccount(options))?.id, account.id)
  assert.equal(reads, 2)
})
