import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from '@aws-sdk/client-s3'

const database = process.env.RECOVERY_TEST_DATABASE_URL
if (database) {
  const url = new URL(database)
  assert.equal(url.protocol, 'mysql:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.pathname, '/recovery_job_test')
}
Object.assign(process.env, { DATABASE_URL: database ?? 'mysql://unused:unused@127.0.0.1:1/recovery_job_test',
  JWT_ACCESS_SECRET: randomUUID(), TOKEN_ENCRYPTION_KEY: randomUUID(), FRONTEND_URL: 'http://localhost' })

test.skipIf(!database)('only permanent deletion releases private copies, journal retries safely and a restored file wins', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const { permanentlyDeleteS3 } = await import('../src/modules/files/s3-permanent-delete.js')
  const { signArtifactPut } = await import('../src/modules/s3/direct-artifact.js')
  const { registerArtifact, cleanPrivateArtifacts } = await import('../src/modules/s3/private-artifacts.js')
  const { reconcile } = await import('../src/modules/compression/object-journal.js')
  const { recoveryObjectKey } = await import('../src/modules/recovery/direct-key.js')
  const { enqueueArchive } = await import('../src/modules/archive/metadata.js')
  const user = await prisma.user.create({ data: { name: 'fixture', email: randomUUID()+'@example.invalid', passwordHash: 'unused' } })
  const userId = user.id
  const account = await prisma.connectedAccount.create({ data: { userId, provider: 's3', providerAccountId: randomUUID(), email: user.email, scopes: [] } })
  const accountId = account.id
  onTestFinished(async () => {
    await prisma.privateArtifact.deleteMany({ where: { userId } })
    await prisma.compressionObject.deleteMany({ where: { userId } })
    await prisma.user.delete({ where: { id: userId } })
    await prisma.$disconnect()
  })
  await prisma.s3StorageConfig.create({ data: { userId, connectedAccountId: accountId, name: 'fixture', bucket: 'fixture',
    region: 'us-east-1', endpoint: 'https://storage.invalid', accessKeyIdEncrypted: encryptText('fixture'), secretAccessKeyEncrypted: encryptText('fixture') } })
  const make = (name: string) => prisma.file.create({ data: { userId, name, provider: 's3', providerFileId: name,
    connectedAccountId: accountId, mimeType: 'image/png', sizeBytes: 100n, checksum: '"revision"', contentSha256: 'a'.repeat(64) }, include: { connectedAccount: true } })
  const source = await make('source')
  const other = await make('other')
  const fileId = source.id
  const archive = await enqueueArchive(userId, [source.id, other.id])
  const copy = await prisma.compressionJob.create({ data: { userId, fileId, task: 'image.compress', status: 'completed',
    mode: 'derivative', originalBytes: 100n, mimeType: 'image/png', sourceVersion: 'a'.repeat(64) } })
  for (const [state, objectId] of [['retained', 'derivative'], ['retire', 'prior']]) {
    const row = await prisma.compressionObject.create({ data: { userId, accountId, jobId: copy.id, objectId, bytes: 100n, etag: '"revision"', state } })
    await reconcile(row)
  }
  const digest = 'b'.repeat(64)
  const artifact = { bytes: 100, digest, mime: 'image/webp', expiresAt: new Date(Date.now() + 60_000) }
  const keys = ['.9drive-private/thumb/a/'+digest+'.webp', '.9drive-private/processing/b/frame-1.webp/'+digest, recoveryObjectKey(source, digest)]
  const unaffected = '.9drive-private/thumb/b/'+digest+'.webp'
  for (const key of keys) await signArtifactPut(source, { ...artifact, key })
  await signArtifactPut(other, { ...artifact, key: unaffected })
  await assert.rejects(registerArtifact(other, { ...artifact, key: keys[0] }), { code: 'ARTIFACT_STALE' })
  const deleted: string[] = []
  let outage = true
  let changed = true
  const spy = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: HeadObjectCommand | DeleteObjectCommand) => {
    const key = command.input.Key ?? ''
    if (command instanceof HeadObjectCommand) {
      const privateKey = key.startsWith('.9drive-private/')
      const checksum = key === keys[1] && changed ? 'c'.repeat(64) : digest
      return { ETag: '"revision"', ContentLength: 100, Metadata: { sha256: digest },
        ...(privateKey ? { ChecksumSHA256: Buffer.from(checksum, 'hex').toString('base64') } : {}) }
    }
    assert.ok(command instanceof DeleteObjectCommand)
    assert.equal(command.input.IfMatch, '"revision"')
    if (outage) throw new Error('fixture outage')
    deleted.push(key)
    return {}
  })
  onTestFinished(() => spy.mockRestore())
  const trash = () => prisma.file.update({ where: { id: fileId }, data: { status: 'deleted', deletedAt: new Date() }, include: { connectedAccount: true } })
  const stale = await trash()
  await assert.rejects(signArtifactPut(source, { ...artifact, key: keys[0] }))
  await prisma.file.update({ where: { id: fileId }, data: { status: 'active', deletedAt: null } })
  await assert.rejects(permanentlyDeleteS3(stale))
  assert.equal(await prisma.privateArtifact.count({ where: { fileId, deleteAfter: null } }), 3)
  await permanentlyDeleteS3(await trash())
  assert.equal(await prisma.file.count({ where: { id: fileId } }), 0)
  assert.ok((await prisma.archiveJob.findUniqueOrThrow({ where: { id: archive.id } })).expiresAt <= new Date())
  await cleanPrivateArtifacts()
  assert.equal(deleted.length, 0)
  await assert.rejects(signArtifactPut(source, { ...artifact, key: keys[0] }))
  const rows = await prisma.compressionObject.findMany({ where: { userId, state: 'discard' } })
  assert.equal(rows.length, 3)
  outage = false
  for (const row of rows) await reconcile(row)
  const expire = () => prisma.privateArtifact.updateMany({ where: { fileId, deleteAfter: { not: null } }, data: { deleteAfter: new Date(0) } })
  assert.equal((await expire()).count, 3)
  await cleanPrivateArtifacts()
  assert.ok(!deleted.includes(keys[1]))
  changed = false
  assert.equal((await expire()).count, 1)
  await cleanPrivateArtifacts()
  assert.deepEqual(deleted.sort(), ['source', 'prior', 'derivative', ...keys].sort())
  assert.equal(await prisma.privateArtifact.count({ where: { userId } }), 1)
  assert.equal(await prisma.compressionObject.count({ where: { userId } }), 0)
  assert.ok(await prisma.compressionQuotaRefresh.findUnique({ where: { accountId } }))
})
