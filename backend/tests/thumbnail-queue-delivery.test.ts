import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import type { QueueSource } from '../src/modules/media/version.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { getThumbnail } = require('../src/modules/media/delivery.js') as typeof import('../src/modules/media/delivery.js')

const file: QueueSource = {
  id: 'photo', userId: 'owner', provider: 's3', connectedAccountId: 'account',
  providerFileId: 'object', checksum: 'original', sizeBytes: 12n, mimeType: 'image/jpeg',
  status: 'active', deletedAt: null,
}
const queued = { status: 'queued', outputKey: null, priority: 100, updatedAt: new Date(0) }

function mockPrismaMethod<Result>(
  t: TestContext, { target, key, run }: { target: object; key: string; run: (query: unknown) => Result },
) {
  const original: unknown = Reflect.get(target, key)
  const mock = t.mock.fn(run)
  assert.ok(Reflect.set(target, key, mock))
  t.after(() => { Reflect.set(target, key, original) })
  return mock
}

test('an interactive queued thumbnail checks owner policy without enqueuing again', async t => {
  const policy = mockPrismaMethod(t, { target: prisma.mediaPolicy, key: 'findUnique', run: async () => ({ imageEnabled: false, videoEnabled: true }) })
  const current = mockPrismaMethod(t, { target: prisma.file, key: 'findUnique', run: async () => file })
  const enqueue = mockPrismaMethod(t, { target: prisma, key: '$transaction', run: () => assert.fail('unexpected enqueue') })

  await assert.rejects(getThumbnail(file, queued), { code: 'MEDIA_UNAVAILABLE' })
  assert.deepEqual(policy.mock.calls[0].arguments[0], { where: { userId: file.userId } })
  assert.equal(current.mock.callCount(), 1)
  assert.equal(enqueue.mock.callCount(), 0)
})

test('a leased thumbnail stays leased but cannot admit a stale source', async t => {
  const policy = mockPrismaMethod(t, { target: prisma.mediaPolicy, key: 'findUnique', run: () => assert.fail('unexpected policy lookup') })
  const enqueue = mockPrismaMethod(t, { target: prisma, key: '$transaction', run: () => assert.fail('unexpected enqueue') })
  mockPrismaMethod(t, { target: prisma.file, key: 'findUnique', run: async () => ({ ...file, checksum: 'replaced' }) })

  await assert.rejects(getThumbnail(file, { ...queued, status: 'leased' }), { code: 'THUMBNAIL_VERSION_STALE' })
  assert.equal(policy.mock.callCount(), 0)
  assert.equal(enqueue.mock.callCount(), 0)
})
