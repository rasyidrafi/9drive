import assert from 'node:assert/strict'
import { mock, onTestFinished, test } from 'bun:test'
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

const digest = 'ab'.repeat(32)
const checksum = Buffer.from(digest, 'hex').toString('base64')
const verified = { ETag: '"original"', VersionId: 'version1', ContentLength: 42, ContentType: 'application/zip' }
const commands: (DeleteObjectCommand | HeadObjectCommand)[] = []
const client = { send: async (command: DeleteObjectCommand | HeadObjectCommand) => {
  commands.push(command)
  if (command instanceof DeleteObjectCommand) return {}
  const id = command.input.Key!.split('/')[2]
  if (id === 'absent') throw Object.assign(new Error('gone'), { name: 'NoSuchKey' })
  if (id === 'temporary') throw Object.assign(new Error('offline'), { status: 503 })
  if (id === 'changed') return { ...verified, ETag: '"new"' }
  if (id === 'version') return { ...verified, VersionId: 'version2' }
  if (id === 'size') return { ...verified, ContentLength: 43 }
  if (id === 'checksum') return { ...verified, ChecksumSHA256: 'wrong' }
  if (id === 'interrupted') return { ...verified, ChecksumSHA256: checksum }
  return verified
} }
mock.module('../src/modules/s3/s3.service.js', () => ({
  getS3ConfigForAccount: async () => ({ bucket: 'fixture' }), acquireS3Client: () => ({ client, release() {} }),
}))
const { prisma } = await import('../src/config/prisma.js')
const { expireArchives } = await import('../src/modules/archive/expiry.js')

test('archive expiry conditionally deletes only the verified generation or a checksum-proven interrupted write', async () => {
  const jobs = ['first', 'absent', 'temporary', 'changed', 'version', 'size', 'checksum', 'interrupted', 'unproven'].map(id => ({
    id, userId: 'owner', accountId: 'account', digest, outputBytes: 42n,
    verifiedVersion: ['interrupted', 'unproven'].includes(id) ? null : 'version1',
    verifiedEtag: ['interrupted', 'unproven'].includes(id) ? null : '"original"',
  }))
  const removed: string[] = []
  const deferred: string[] = []
  for (const [method, implementation] of Object.entries({
    findMany: async () => jobs,
    deleteMany: async ({ where }: { where: { id: string } }) => { removed.push(where.id) },
    updateMany: async ({ where }: { where: { id: string } }) => { deferred.push(where.id) },
  })) {
    const original = Reflect.get(prisma.archiveJob, method)
    Reflect.set(prisma.archiveJob, method, implementation)
    onTestFinished(() => { Reflect.set(prisma.archiveJob, method, original) })
  }
  await expireArchives('owner', AbortSignal.timeout(5_000))
  assert.deepEqual(removed, ['first', 'absent', 'interrupted'])
  assert.deepEqual(deferred, ['temporary', 'changed', 'version', 'size', 'checksum', 'unproven'])
  const deletes = commands.filter(command => command instanceof DeleteObjectCommand)
  assert.equal(deletes.length, 2)
  for (const command of deletes) {
    assert.equal(command.input.IfMatch, verified.ETag)
    assert.equal(command.input.VersionId, verified.VersionId)
  }
})
