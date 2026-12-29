import { mock, test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { HttpError } = await import('../src/utils/http-error.js')
let onSign = () => {}
let signCalls = 0
mock.module('../src/modules/recovery/direct-s3.js', () => ({
  verifyRecoveryDownload: async () => { onSign() },
  signRecoveryDownload: async () => {
    signCalls++
    onSign()
    return 'https://storage.example.test/signed?secret=redacted'
  },
}))
const { prisma } = require('../src/config/prisma.js')
const { deliverRecovery } = require('../src/modules/recovery/delivery.js')
const { issuePreview } = require('../src/modules/renditions/session.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')

test('direct recovery signs only GET and rechecks the session and publication after signing', async () => {
  const oldEnabled = process.env.MEDIA_RECOVERY_ENABLED
  const oldRoot = process.env.MEDIA_RECOVERY_DIRECTORY
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  delete process.env.MEDIA_RECOVERY_DIRECTORY
  const file: any = { id: 'file', userId: 'owner', status: 'active', deletedAt: null,
    provider: 's3', connectedAccountId: 'account', providerFileId: 'source', checksum: 'checksum',
    sizeBytes: 6n, mimeType: 'video/mp4', contentSha256: 'a'.repeat(64), pendingSha256: null }
  const job: any = { artifactKey: 'b'.repeat(64), outputDigest: 'c'.repeat(64), outputBytes: 6n,
    outputMime: 'video/mp4', outcome: 'REPAIRED' }
  const originalFile = prisma.file.findFirst
  const originalJob = prisma.mediaRecoveryJob.findFirst
  const originalUpdate = prisma.mediaRecoveryJob.updateMany
  const updates: any[] = []
  prisma.mediaRecoveryJob.updateMany = async (options: unknown) => { updates.push(options); return { count: 1 } }
  let active = true
  prisma.file.findFirst = async () => active ? file : null
  prisma.mediaRecoveryJob.findFirst = async () => job
  const app = express()
  app.get('/files/preview/:token/recovery/:artifactKey', deliverRecovery)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${issuePreview(file, 'session').path}/recovery/${job.artifactKey}`
  try {
    signCalls = 0
    let response = await fetch(url, { method: 'HEAD', redirect: 'manual' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-length'), '6')
    assert.equal(signCalls, 0)
    response = await fetch(url, { redirect: 'manual' })
    assert.equal(response.status, 307)
    assert.equal(response.headers.get('location'), 'https://storage.example.test/signed?secret=redacted')
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    onSign = () => { active = false }
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 404)
    active = true
    onSign = () => { job.outputDigest = 'd'.repeat(64) }
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 404)
    job.outputDigest = 'c'.repeat(64)
    onSign = () => { file.checksum = 'changed' }
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 404)
    file.checksum = 'checksum'
    process.env.MEDIA_RECOVERY_DIRECTORY = '/nonexistent'
    onSign = () => { throw new Error('signing failed') }
    response = await fetch(url, { redirect: 'manual' })
    assert.equal(response.status, 500)
    assert.equal(response.headers.get('location'), null)
    onSign = () => { throw new HttpError(502, 'ARTIFACT_UNVERIFIED', 'Storage unavailable') }
    assert.equal((await fetch(url, { redirect: 'manual' })).status, 502)
    assert.equal(updates.length, 0)
    for (const method of ['GET', 'HEAD']) {
      onSign = () => { throw new HttpError(409, 'ARTIFACT_STALE', 'Storage changed') }
      response = await fetch(url, { method, redirect: 'manual' })
      assert.equal(response.status, 404)
      assert.equal(response.headers.get('location'), null)
      const { where, data } = updates.at(-1)
      assert.equal(where.status, 'READY')
      assert.equal(where.artifactKey, job.artifactKey)
      assert.equal(where.outputDigest, job.outputDigest)
      assert.equal(where.file.contentSha256, file.contentSha256)
      assert.equal(data.status, 'QUEUED')
      assert.equal(data.previewRestricted, true)
      assert.equal(data.artifactKey, null)
      assert.equal(data.attempt, 0)
    }
    assert.equal(updates.length, 2)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    prisma.file.findFirst = originalFile
    prisma.mediaRecoveryJob.findFirst = originalJob
    prisma.mediaRecoveryJob.updateMany = originalUpdate
    onSign = () => {}
    if (oldEnabled === undefined) delete process.env.MEDIA_RECOVERY_ENABLED
    else process.env.MEDIA_RECOVERY_ENABLED = oldEnabled
    if (oldRoot === undefined) delete process.env.MEDIA_RECOVERY_DIRECTORY
    else process.env.MEDIA_RECOVERY_DIRECTORY = oldRoot
  }
})
