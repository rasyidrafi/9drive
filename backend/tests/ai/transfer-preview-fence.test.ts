import { test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { createVisualFrames } = require('../../src/modules/ai/still-preview.js')
const { reconstructSourceFrame } = require('../../src/modules/ai/people-thumbnail.js')

test('unverified uploads cannot enter AI rendering or retained-frame lookup', async () => {
  const file = { id: 'file', pendingSha256: 'pending', userId: 'owner', provider: 's3', providerFileId: 'key',
    connectedAccountId: 'account', checksum: 'checksum', sizeBytes: 100n, mimeType: 'image/jpeg' }
  const signal = new AbortController().signal
  await assert.rejects(createVisualFrames({ file, task: 'face.analysis', edge: 512, signal }), { code: 'PREVIEW_UNAVAILABLE' })
  await assert.rejects(reconstructSourceFrame(file, { digest: 'digest', signal }), { code: 'PREVIEW_UNAVAILABLE' })
})
