import { mock, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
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
const queued = { id: 'job', status: 'queued', outputKey: null, outputBytes: null, priority: 100, updatedAt: new Date(0) }

function mockPrismaMethod<Result>(
  { target, key, run }: { target: object; key: string; run: (query: unknown) => Result },
) {
  const original: unknown = Reflect.get(target, key)
  const replacement = mock(run)
  assert.ok(Reflect.set(target, key, replacement))
  onTestFinished(() => { Reflect.set(target, key, original) })
  return replacement
}

test('an interactive queued thumbnail checks owner policy without enqueuing again', async () => {
  mockPrismaMethod({ target: prisma.mediaJob, key: 'findMany', run: async () => [] })
  const policy = mockPrismaMethod({ target: prisma.mediaPolicy, key: 'findUnique', run: async () => ({ imageEnabled: false, videoEnabled: true }) })
  const current = mockPrismaMethod({ target: prisma.file, key: 'findUnique', run: async () => file })
  const enqueue = mockPrismaMethod({ target: prisma, key: '$transaction', run: () => assert.fail('unexpected enqueue') })

  await assert.rejects(getThumbnail(file, { snapshot: queued }), { code: 'MEDIA_UNAVAILABLE' })
  assert.deepEqual(policy.mock.calls[0][0], { where: { userId: file.userId } })
  assert.equal(current.mock.calls.length, 1)
  assert.equal(enqueue.mock.calls.length, 0)
})

test('a leased thumbnail stays leased but cannot admit a stale source', async () => {
  mockPrismaMethod({ target: prisma.mediaJob, key: 'findMany', run: async () => [] })
  const policy = mockPrismaMethod({ target: prisma.mediaPolicy, key: 'findUnique', run: () => assert.fail('unexpected policy lookup') })
  const enqueue = mockPrismaMethod({ target: prisma, key: '$transaction', run: () => assert.fail('unexpected enqueue') })
  mockPrismaMethod({ target: prisma.file, key: 'findUnique', run: async () => ({ ...file, checksum: 'replaced' }) })

  await assert.rejects(getThumbnail(file, { snapshot: { ...queued, status: 'leased' } }), { code: 'THUMBNAIL_VERSION_STALE' })
  assert.equal(policy.mock.calls.length, 0)
  assert.equal(enqueue.mock.calls.length, 0)
})
