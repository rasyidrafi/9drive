import { test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../src/config/prisma.js')
const { sourceVersion } = require('../src/modules/media/version.js')
const { ownerPresentations } = require('../src/modules/files/file-route-presentation.js')

const file = (id: string, overrides: Record<string, unknown> = {}) => ({ id, userId: 'owner', status: 'active', deletedAt: null,
  provider: 's3', connectedAccountId: 'account', providerFileId: id, checksum: null, sizeBytes: 10n,
  mimeType: 'application/octet-stream', contentSha256: 'a'.repeat(64), pendingSha256: null, ...overrides })
const job = (source: any, overrides: Record<string, unknown> = {}) => ({ userId: source.userId, fileId: source.id,
  sourceVersion: sourceVersion(source), sourceSha256: source.contentSha256, artifactKey: 'b'.repeat(64),
  outputDigest: 'c'.repeat(64), outputBytes: 10n, outputMime: 'image/gif', outcome: 'PARTIAL',
  coverageSummary: { frames: 2, totalFrames: null, missingTail: true }, ...overrides })

test('owner listings expose only current scoped ready presentation metadata', async () => {
  const savedRoot = process.env.MEDIA_RECOVERY_DIRECTORY
  const savedEnabled = process.env.MEDIA_RECOVERY_ENABLED
  const savedFind = prisma.mediaRecoveryJob.findMany
  process.env.MEDIA_RECOVERY_ENABLED = 'true'
  process.env.MEDIA_RECOVERY_DIRECTORY = '/tmp'
  const a = file('a'), stale = file('stale'), other = file('other', { userId: 'other' })
  const calls: any[] = []
  prisma.mediaRecoveryJob.findMany = async (args: any) => {
    calls.push(args)
    return [job(a, { outputMime: 'video/mp4' }), job(a), job(stale, { sourceVersion: '0'.repeat(64) }), job(other)]
  }
  try {
    const result = await ownerPresentations('owner', [a, stale, other])
    assert.deepEqual(result.get('a'), { mimeType: 'image/gif', outcome: 'PARTIAL', version: 'b'.repeat(64) })
    assert.equal(result.has('stale'), false)
    assert.equal(result.has('other'), false)
    assert.deepEqual(calls[0].where.OR.map((item: any) => item.fileId), ['a', 'stale'])
    assert.equal(calls[0].where.OR[0].file.contentSha256, a.contentSha256)
    assert.equal(calls[0].where.OR[0].sourceVersion, sourceVersion(a))
    assert.equal(calls[0].where.file.connectedAccount.status, 'connected')
    assert.equal(calls[0].where.file.user.status, 'active')
    assert.equal(calls[0].where.status, 'READY')
    assert.equal(calls[0].take, 16)
    process.env.MEDIA_RECOVERY_ENABLED = 'false'
    assert.equal((await ownerPresentations('owner', [a])).size, 0)
    assert.equal(calls.length, 1)
    process.env.MEDIA_RECOVERY_ENABLED = 'true'
    assert.equal((await ownerPresentations('owner', [a])).get('a')?.mimeType, 'image/gif')
    assert.equal(calls.length, 2)
  } finally {
    prisma.mediaRecoveryJob.findMany = savedFind
    if (savedRoot === undefined) delete process.env.MEDIA_RECOVERY_DIRECTORY
    else process.env.MEDIA_RECOVERY_DIRECTORY = savedRoot
    if (savedEnabled === undefined) delete process.env.MEDIA_RECOVERY_ENABLED
    else process.env.MEDIA_RECOVERY_ENABLED = savedEnabled
  }
})
