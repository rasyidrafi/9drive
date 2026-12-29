import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const sign = mock(async () => 'https://storage.example/object?signature=test')
mock.module('../src/modules/s3/direct-artifact.js', () => ({ signArtifactGet: sign }))
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { getThumbnail } = require('../src/modules/media/delivery.js') as typeof import('../src/modules/media/delivery.js')

test('authorized completed thumbnail signs its exact immutable artifact and rechecks the source', async () => {
  const file = { id: 'photo', userId: 'owner', provider: 's3', connectedAccountId: 'account',
    providerFileId: 'object', checksum: 'original', sizeBytes: 12n, mimeType: 'image/jpeg', status: 'active', deletedAt: null }
  const digest = 'a'.repeat(64)
  const job = { id: 'job', status: 'completed', outputKey: `.9drive-private/thumb/job/${'d'.repeat(64)}/${digest}.webp`,
    outputBytes: 100, priority: 100, updatedAt: new Date(0) }
  const original = prisma.file.findUnique
  Reflect.set(prisma.file, 'findUnique', mock(async () => file))
  try {
    assert.equal(await getThumbnail(file, { snapshot: job }), 'https://storage.example/object?signature=test')
    assert.deepEqual(sign.mock.calls[0], [file, { key: job.outputKey, bytes: 100, digest, mime: 'image/webp' }])
  } finally {
    Reflect.set(prisma.file, 'findUnique', original)
  }
})
