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
