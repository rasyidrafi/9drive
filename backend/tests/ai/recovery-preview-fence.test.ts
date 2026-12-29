import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../../src/config/prisma.js')
const { createVisualFrames } = require('../../src/modules/ai/still-preview.js')
const { reconstructSourceFrame } = require('../../src/modules/ai/people-thumbnail.js')

test('restricted recovery generations cannot enter AI rendering or retained-frame lookup', async () => {
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findFirst = prisma.mediaRecoveryJob.findFirst
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  let queries = 0
  Reflect.set(prisma.mediaRecoveryJob, 'findFirst', async () => {
    queries++
    return { sourceSha256: 'digest', file: { contentSha256: 'digest' } }
  })
  onTestFinished(() => {
    Reflect.set(prisma.mediaRecoveryJob, 'findFirst', findFirst)
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  })
  const file = { id: 'file', userId: 'owner', provider: 's3', providerFileId: 'key',
    connectedAccountId: 'account', checksum: 'checksum', sizeBytes: 100n, mimeType: 'image/jpeg' }
  const signal = new AbortController().signal
  await assert.rejects(createVisualFrames({ file, task: 'face.analysis', edge: 512, signal }), { code: 'PREVIEW_UNAVAILABLE' })
  await assert.rejects(reconstructSourceFrame(file, { digest: 'digest', signal }), { code: 'PREVIEW_UNAVAILABLE' })
  assert.equal(queries, 2)
})
