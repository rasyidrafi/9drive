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

test('a failed quota refresh never reuses a roomy but expired capped snapshot', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { selectAccount } = await import('../src/modules/uploads/upload-route-account.js')
  const account = {
    id: 'target', provider: 's3', createdAt: new Date(),
    storageAccount: { totalBytes: 100n, availableBytes: 100n, lastSyncedAt: new Date(0) },
    s3StorageConfig: { status: 'active', quotaBytes: 100n },
  }
  let reads = 0
  let failures = 0
  const stub = (delegate: object, name: string, replacement: () => Promise<unknown>) => {
    const original = Reflect.get(delegate, name)
    onTestFinished(() => { Reflect.set(delegate, name, original) })
    Reflect.set(delegate, name, replacement)
  }
  stub(prisma.connectedAccount, 'findMany', async () => { reads++; return [account] })
  stub(prisma.s3StorageConfig, 'findFirstOrThrow', async () => { throw new Error('Storage unavailable') })
  stub(prisma.connectedAccount, 'update', async () => { failures++ })
  stub(prisma.uploadSession, 'groupBy', async () => [])
  const options = { userId: 'owner', sizeBytes: 1n, targetAccountId: account.id }
  assert.equal(await selectAccount(options), null)
  assert.equal(reads, 2)
  assert.equal(failures, 1)
  account.storageAccount.lastSyncedAt = new Date()
  assert.equal((await selectAccount(options))?.id, account.id)
  assert.equal(reads, 3)
  assert.equal(failures, 1)
})
