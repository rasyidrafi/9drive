import { test } from 'bun:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { prepareRecoveryArtifact } = require('../src/modules/recovery/artifacts.js')
const { deliverRecovery, lookupRecoveryPresentation, parseRecoveryRange } = require('../src/modules/recovery/delivery.js')
const { issuePreview } = require('../src/modules/renditions/session.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { createPreviewToken } = require('../src/modules/files/file-route-preview.js')
const { sourceVersion } = require('../src/modules/media/version.js')

test('recovery delivery fences session, owner, account and source, verifies digest and serves exact ranges', async () => {
  const root = await mkdtemp(join(tmpdir(), 'recovery-delivery-'))
  const oldRoot = process.env.MEDIA_RECOVERY_DIRECTORY
  process.env.MEDIA_RECOVERY_DIRECTORY = root
  const originalFileFind = prisma.file.findFirst
  const originalJobFind = prisma.mediaRecoveryJob.findFirst
  const file: any = { id: 'file-1', userId: 'owner-1', status: 'active', deletedAt: null,
    provider: 's3', connectedAccountId: 'account-1', providerFileId: 'source-1', checksum: 'checksum',
    sizeBytes: 6n, mimeType: 'video/mp4', contentSha256: 'a'.repeat(64), pendingSha256: null }
  const artifact = await prepareRecoveryArtifact({ root, source: (async function* () { yield Buffer.from('abcdef') })(),
    maxBytes: 10n, signal: new AbortController().signal })
  const job: any = { userId: file.userId, fileId: file.id, sourceVersion: sourceVersion(file), sourceSha256: file.contentSha256,
    status: 'READY', outcome: 'PARTIAL', artifactKey: artifact.artifactKey, outputMime: 'image/gif',
    coverageSummary: { frames: 2, totalFrames: null, missingTail: true },
    outputBytes: artifact.outputBytes, outputDigest: artifact.digest }
  let active = true
  let accountConnected = true
  let calls = 0
  let revokeOnSecondLookup = false
  prisma.file.findFirst = async ({ where }: any) => active && accountConnected && where.id === file.id ? file : null
  prisma.mediaRecoveryJob.findFirst = async ({ where }: any) => {
    calls++
    if (revokeOnSecondLookup && calls % 2 === 0) active = false
    assert.equal(where.file.user.status, 'active')
    assert.equal(where.file.connectedAccount.status, 'connected')
    assert.equal(where.file.userId, file.userId)
    return active && accountConnected && where.userId === job.userId && where.fileId === job.fileId
      && where.sourceVersion === job.sourceVersion && where.sourceSha256 === job.sourceSha256 && job.status === 'READY' ? job : null
  }
  const app = express()
  app.get('/files/preview/:token/recovery/:artifactKey', deliverRecovery)
  app.use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const path = `${issuePreview(file, 'session-1').path}/recovery/${artifact.artifactKey}`
  try {
    assert.equal((await lookupRecoveryPresentation(file))?.outcome, 'PARTIAL')
    assert.equal((await lookupRecoveryPresentation(file))?.coverage?.frames, 2)
    const coverage = job.coverageSummary
    job.coverageSummary = null
    assert.equal((await fetch(base + path)).status, 404)
    job.coverageSummary = coverage
    let response = await fetch(base + path, { headers: { Range: 'bytes=1-3' } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), 'bytes 1-3/6')
    assert.equal(response.headers.get('content-length'), '3')
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(await response.text(), 'bcd')
    response = await fetch(base + path, { headers: { Range: 'bytes=-2' } })
    assert.equal(response.status, 206)
    assert.equal(await response.text(), 'ef')
    response = await fetch(base + path, { headers: { Range: 'bytes=9-' } })
    assert.equal(response.status, 416)
    assert.equal(response.headers.get('content-range'), 'bytes */6')
    response = await fetch(base + path, { headers: { Range: 'bytes=1-2', 'If-Range': 'unknown' } })
    assert.equal(response.status, 200)
    assert.equal(await response.text(), 'abcdef')
    response = await fetch(base + path, { method: 'HEAD' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-length'), '6')
    assert.equal((await fetch(base + path.replace(artifact.artifactKey, 'b'.repeat(64)))).status, 404)
    job.outputDigest = '0'.repeat(64)
    assert.equal((await fetch(base + path)).status, 404)
    job.outputDigest = artifact.digest
    accountConnected = false
    assert.equal((await fetch(base + path)).status, 404)
    accountConnected = true
    active = false
    assert.equal((await fetch(base + path)).status, 404)
    active = true
    file.checksum = 'changed'
    assert.equal((await fetch(base + path)).status, 404)
    file.checksum = 'checksum'
    calls = 0
    revokeOnSecondLookup = true
    assert.equal((await fetch(base + path)).status, 404)
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    prisma.file.findFirst = originalFileFind
    prisma.mediaRecoveryJob.findFirst = originalJobFind
    if (oldRoot === undefined) delete process.env.MEDIA_RECOVERY_DIRECTORY
    else process.env.MEDIA_RECOVERY_DIRECTORY = oldRoot
    await rm(root, { recursive: true, force: true })
  }
})

test('recovery ranges reject malformed, multiple and out-of-bounds requests', () => {
  assert.equal(parseRecoveryRange(undefined, 6), undefined)
  assert.deepEqual(parseRecoveryRange('bytes=2-', 6), { start: 2, end: 5 })
  assert.deepEqual(parseRecoveryRange('bytes=-100', 6), { start: 0, end: 5 })
  for (const range of ['bytes=0-1,3-4', 'bytes=-0', 'bytes=6-', 'bytes=4-2', 'items=1-2', 'bytes=-']) {
    assert.equal(parseRecoveryRange(range, 6), 'unsatisfiable')
  }
})


test('owner preview policy blocks legacy playback even when recovery is not requested', async () => {
  const oldRoot = process.env.MEDIA_RECOVERY_DIRECTORY
  process.env.MEDIA_RECOVERY_DIRECTORY = '/tmp'
  const originalFile = prisma.file.findFirstOrThrow
  const originalJob = prisma.mediaRecoveryJob.findFirst
  const file: any = { id: 'image-1', userId: 'owner-1', status: 'active', deletedAt: null,
    provider: 's3', connectedAccountId: 'account-1', providerFileId: 'source-1', checksum: null,
    sizeBytes: 6n, mimeType: 'image/jpeg', contentSha256: 'a'.repeat(64), pendingSha256: null }
  let jobQueries = 0
  prisma.file.findFirstOrThrow = async ({ where }: any) => {
    assert.equal(where.userId, 'owner-1')
    assert.equal(where.connectedAccount.status, 'connected')
    return file
  }
  prisma.mediaRecoveryJob.findFirst = async () => {
    jobQueries++
    return { artifactKey: 'b'.repeat(64), outputDigest: 'c'.repeat(64), outputBytes: 6n,
      outputMime: 'image/webp', outcome: 'REPAIRED', sourceSha256: file.contentSha256, file: { contentSha256: file.contentSha256 } }
  }
  const response = () => {
    let body: any
    const res: any = { status: () => res, set: () => res, json: (value: any) => { body = value; return res } }
    return { res, body: () => body }
  }
  try {
    const ordinary = response()
    await createPreviewToken({ params: { id: file.id }, user: { id: file.userId, sessionId: 'session' }, query: {} }, ordinary.res)
    assert.equal(jobQueries, 1)
    assert.equal(ordinary.body().recovery, undefined)
    const opted = response()
    await createPreviewToken({ params: { id: file.id }, user: { id: file.userId, sessionId: 'session' }, query: { recovery: '1' } }, opted.res)
    assert.equal(jobQueries, 2)
    assert.equal(opted.body().recovery.outcome, 'REPAIRED')
    assert.equal(opted.body().recovery.path, `${opted.body().path}/recovery/${'b'.repeat(64)}`)
    const { assertLegacyPreviewAllowed } = await import('../src/modules/recovery/restrictions.js')
    await assert.rejects(assertLegacyPreviewAllowed(file), /This preview is not available/)
  } finally {
    prisma.file.findFirstOrThrow = originalFile
    prisma.mediaRecoveryJob.findFirst = originalJob
    if (oldRoot === undefined) delete process.env.MEDIA_RECOVERY_DIRECTORY
    else process.env.MEDIA_RECOVERY_DIRECTORY = oldRoot
  }
})


test('original attachment capability is separate from preview and rechecks source and session', async () => {
  const { issueOriginalAttachment, resolveOriginalAttachment, resolvePreview } = await import('../src/modules/renditions/session.js')
  const file: any = { id: 'attachment', userId: 'owner', status: 'active', deletedAt: null,
    provider: 's3', connectedAccountId: 'account', providerFileId: 'source', checksum: null,
    sizeBytes: 6n, mimeType: 'video/mp4', contentSha256: 'a'.repeat(64), pendingSha256: null }
  const first = prisma.file.findFirst
  let active = true
  prisma.file.findFirst = async ({ where }: any) => {
    assert.equal(where.user.sessions.some.id, 'owner-session')
    return active ? file : null
  }
  try {
    const preview = issuePreview(file, 'owner-session').path.split('/').at(-1) ?? ''
    const attachment = issueOriginalAttachment(file, 'owner-session').path.split('/').at(-1) ?? ''
    assert.equal((await resolveOriginalAttachment(attachment)).id, file.id)
    await assert.rejects(resolveOriginalAttachment(preview))
    await assert.rejects(resolvePreview(attachment))
    active = false
    await assert.rejects(resolveOriginalAttachment(attachment))
    active = true
    file.contentSha256 = 'b'.repeat(64)
    await assert.rejects(resolveOriginalAttachment(attachment))
    file.contentSha256 = 'a'.repeat(64)
    file.checksum = 'replaced'
    await assert.rejects(resolveOriginalAttachment(attachment))
  } finally { prisma.file.findFirst = first }
})
