import { afterEach, mock, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { provider } = await import('../src/modules/compression/provider.js')
const { directTransfer } = await import('../src/modules/compression/direct.js')
const { openUpload } = await import('../src/modules/compression/transfer.js')
const { reconcile } = await import('../src/modules/compression/object-journal.js')
const { sourceVersion } = await import('../src/modules/media/version.js')

function googleJob() {
  const file = {
    id: 'file', userId: 'owner', connectedAccountId: 'account', provider: 'google_drive',
    providerFileId: 'original', status: 'active', deletedAt: null, sizeBytes: 1000n,
    mimeType: 'image/png', checksum: null, compressedVersion: null,
    connectedAccount: { id: 'account', userId: 'owner', provider: 'google_drive', status: 'connected' },
  }
  return { id: 'job', userId: 'owner', file, status: 'leased', sourceVersion: sourceVersion(file),
    originalBytes: 1000n, sourceEtag: 'version', objectId: null, task: 'image.compress',
    workerId: 'worker', leaseHash: 'lease', leaseExpiresAt: new Date(Date.now() + 60_000) }
}

test('Google compression is rejected before creating or resuming a transfer', async () => {
  const job = googleJob()
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected provider call'))
  const declaration = { size: 100n, mime: 'image/webp', sha256: 'a'.repeat(64) }
  const expected = { code: 'COMPRESSION_DIRECT_UNAVAILABLE' }
  assert.throws(() => provider(job.file as unknown as Parameters<typeof provider>[0]), expected)
  await assert.rejects(openUpload(job as Parameters<typeof openUpload>[0], declaration), expected)
  await assert.rejects(openUpload({ ...job, objectId: 'legacy', outputBytes: declaration.size,
    outputMime: declaration.mime, sha256: declaration.sha256 } as Parameters<typeof openUpload>[0], declaration), expected)
  await assert.rejects(directTransfer(job as Parameters<typeof directTransfer>[0], { action: 'input' }), expected)
  assert.equal(fetch.mock.calls.length, 0)
})

test('unsupported provider rejection does not bypass owner or account checks', () => {
  const { file } = googleJob()
  assert.throws(() => provider({ ...file, connectedAccount: { ...file.connectedAccount, userId: 'other' } } as unknown as Parameters<typeof provider>[0]),
    { code: 'COMPRESSION_STALE' })
  assert.throws(() => provider({ ...file, connectedAccount: { ...file.connectedAccount, status: 'disconnected' } } as unknown as Parameters<typeof provider>[0]),
    { code: 'COMPRESSION_STALE' })
})

test('legacy Google journal rows are retained without provider operations', async () => {
  const findAccount = spyOn(prisma.connectedAccount, 'findFirst').mockResolvedValue(googleJob().file.connectedAccount as never)
  const findJob = spyOn(prisma.compressionJob, 'findUnique').mockImplementation(() => { throw new Error('unexpected job lookup') })
  const fetch = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected provider call'))
  await reconcile({ id: 'row', accountId: 'account', userId: 'owner', objectId: 'old-object', jobId: 'job',
    state: 'discard', session: 'legacy-session' } as Parameters<typeof reconcile>[0])
  assert.deepEqual(findAccount.mock.calls[0]?.[0], { where: { id: 'account', userId: 'owner', status: 'connected' } })
  assert.equal(findJob.mock.calls.length, 0)
  assert.equal(fetch.mock.calls.length, 0)
})

afterEach(() => { mock.restore() })
