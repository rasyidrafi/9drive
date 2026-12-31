import { describe, test } from 'bun:test'
import assert from 'node:assert/strict'
import { Prisma, PrismaClient } from '@prisma/client'
import { fitsManagedQuota, lockManagedQuota, managedBytesByAccount } from '../src/modules/s3/managed-quota.js'

test('routing reads only keyed ledger rows and fails closed when a capped account has no counter', async () => {
  let queries = 0
  const tx = {
    $queryRaw: async (query: Prisma.Sql) => {
      queries++
      assert.match(query.sql, /FROM s3_managed_quotas\s+WHERE account_id IN \(\?\)/)
      assert.doesNotMatch(query.sql, /UNION|SUM\(/)
      assert.deepEqual(query.values, ['missing'])
      return []
    },
  } as unknown as Prisma.TransactionClient
  assert.deepEqual(await managedBytesByAccount(tx, []), new Map())
  assert.equal(queries, 0)
  assert.equal(await fitsManagedQuota(tx, { accountId: 'missing', size: 1n, quotaBytes: 100n }), false)
  assert.equal(queries, 1)
})

// The harness seeds the previous release and applies the real migration before running these tests.
const databaseUrl = process.env.MANAGED_QUOTA_TEST_DATABASE_URL
describe.skipIf(!databaseUrl)('transactional quota SQL on disposable MySQL', () => {
  const client = () => {
    assert.ok(databaseUrl)
    const url = new URL(databaseUrl)
    assert.equal(url.protocol, 'mysql:')
    assert.equal(url.hostname, '127.0.0.1')
    assert.equal(url.pathname, '/managed_quota_test')
    return new PrismaClient({ datasourceUrl: databaseUrl })
  }

  const used = async (tx: Prisma.TransactionClient, accountId = 'a') => (await managedBytesByAccount(tx, [accountId])).get(accountId)
  const rollback = new Error('rollback fixture')

  test('backfills active and disconnected buckets, not provider audit counters', async () => {
    const db = client()
    try {
      assert.deepEqual(await managedBytesByAccount(db, ['a', 'b', 'drive']), new Map([['a', 233n], ['b', 14n]]))
      await assert.rejects(db.$transaction(async tx => {
        const config = await lockManagedQuota(tx, 'a')
        assert.deepEqual(config, { quotaBytes: 250n })
        assert.equal(await fitsManagedQuota(tx, { accountId: 'a', size: 17n, quotaBytes: 250n }), true)
        assert.equal(await fitsManagedQuota(tx, { accountId: 'a', size: 18n, quotaBytes: 250n }), false)
        await tx.storageAccount.update({ where: { connectedAccountId: 'a' }, data: { usedBytes: 100n, availableBytes: 150n } })
        assert.equal(await used(tx), 233n)
        throw rollback
      }), error => error === rollback)
    } finally {
      await db.$disconnect()
    }
  })

  test('publication, trash, journal handoffs and cleanup roll back with their source records', async () => {
    const db = client()
    try {
      await assert.rejects(db.$transaction(async tx => {
        const size = 9_007_199_254_740_993n
        const upload = { id: 'large', userId: 'owner', targetConnectedAccountId: 'a', status: 's3_busy', fileName: 'large',
          mimeType: 'image/png', sizeBytes: size, expectedSha256: 'e'.repeat(64) }
        await tx.uploadSession.create({ data: upload })
        assert.equal(await used(tx), 233n + size)
        await tx.uploadSession.update({ where: { id: upload.id }, data: { status: 's3_multipart', s3Offset: 2n } })
        assert.equal(await used(tx), 233n + size)
        await tx.uploadSession.update({ where: { id: upload.id }, data: { status: 'completed' } })
        await tx.file.create({ data: { id: upload.id, userId: upload.userId, connectedAccountId: 'a', provider: 's3',
          providerFileId: 'uploaded', name: upload.fileName, mimeType: upload.mimeType, sizeBytes: size } })
        assert.equal(await used(tx), 233n + size)
        await tx.file.update({ where: { id: upload.id }, data: { status: 'deleted', deletedAt: new Date() } })
        assert.equal(await used(tx), 233n + size)
        await tx.file.delete({ where: { id: upload.id } })
        await tx.uploadSession.delete({ where: { id: 'first-hold' } })
        assert.equal(await used(tx), 226n)

        // The original stays charged while its journal row waits for provider cleanup.
        await tx.file.update({ where: { id: 'published' }, data: { providerFileId: 'discard', sizeBytes: 10n } })
        await tx.compressionObject.update({ where: { id: 'journal-new' }, data: { state: 'retire' } })
        assert.equal(await used(tx), 226n)
        await tx.compressionObject.delete({ where: { id: 'journal-new' } })
        assert.equal(await used(tx), 166n)
        await tx.compressionObject.delete({ where: { id: 'journal-delete' } })
        assert.equal(await used(tx), 166n, 'deleting a journal row must not uncharge a published file')
        await tx.file.update({ where: { id: 'published' }, data: { connectedAccountId: 'b', sizeBytes: 12n } })
        assert.equal(await used(tx), 156n)
        assert.equal(await used(tx, 'b'), 26n)

        await tx.file.create({ data: { id: 'trash-alias', userId: 'owner', connectedAccountId: 'a', provider: 's3',
          providerFileId: 'trash', name: 'alias', mimeType: 'image/png', sizeBytes: 20n } })
        await tx.compressionObject.create({ data: { id: 'journal-trash', accountId: 'a', userId: 'owner', jobId: 'trash',
          objectId: 'trash', state: 'discard', bytes: 20n } })
        assert.equal(await used(tx), 176n, 'the journal does not add a third charge')
        await tx.file.delete({ where: { id: 'trash' } })
        assert.equal(await used(tx), 156n)
        await tx.file.delete({ where: { id: 'trash-alias' } })
        assert.equal(await used(tx), 156n, 'the last file hands its charge to deferred cleanup')
        await tx.compressionObject.delete({ where: { id: 'journal-trash' } })
        assert.equal(await used(tx), 136n)
        throw rollback
      }), error => error === rollback)
      assert.deepEqual(await managedBytesByAccount(db, ['a', 'b']), new Map([['a', 233n], ['b', 14n]]))
      assert.equal((await db.file.findUniqueOrThrow({ where: { id: 'published' } })).providerFileId, 'new')
      assert.equal(await db.file.findUnique({ where: { id: 'large' } }), null)
    } finally {
      await db.$disconnect()
    }
  })

  test('tracks private artifacts and declared archives until cleanup, including fresh connections', async () => {
    const db = client()
    try {
      await assert.rejects(db.$transaction(async tx => {
        await tx.connectedAccount.create({ data: { id: 'fresh', userId: 'owner', provider: 's3', providerAccountId: 'fresh',
          email: 'fresh@test.invalid', scopes: [] } })
        assert.equal(await used(tx, 'fresh'), 0n)
        await tx.privateArtifact.update({ where: { id: 'artifact' }, data: { deleteAfter: new Date() } })
        assert.equal(await used(tx), 233n)
        await tx.privateArtifact.delete({ where: { id: 'artifact' } })
        assert.equal(await used(tx), 222n)
        await tx.archiveJob.update({ where: { id: 'queued' }, data: { outputBytes: 5n, status: 'running' } })
        await tx.archiveJob.update({ where: { id: 'foreign-archive' }, data: { outputBytes: 1200n } })
        assert.equal(await used(tx), 227n)
        await tx.archiveJob.update({ where: { id: 'queued' }, data: { status: 'ready' } })
        assert.equal(await used(tx), 227n)
        await tx.archiveJob.delete({ where: { id: 'queued' } })
        assert.equal(await used(tx), 222n)
        await tx.connectedAccount.delete({ where: { id: 'b' } })
        assert.equal(await used(tx, 'b'), undefined)
        throw rollback
      }), error => error === rollback)
      assert.deepEqual(await managedBytesByAccount(db, ['a', 'b', 'fresh']), new Map([['a', 233n], ['b', 14n]]))
    } finally {
      await db.$disconnect()
    }
  })

  test('FK cascades remove ledgers and object references without charging another account', async () => {
    const db = client()
    try {
      // MySQL skips triggers on cascaded writes: the ledger must be on the same ownership tree as the files.
      await assert.rejects(db.$transaction(async tx => {
        await tx.connectedAccount.delete({ where: { id: 'a' } })
        assert.equal(await used(tx), undefined)
        assert.equal(await tx.s3ManagedObject.count({ where: { accountId: 'a' } }), 0)
        assert.equal(await tx.file.count({ where: { connectedAccountId: 'a' } }), 0)
        assert.equal((await tx.uploadSession.findUniqueOrThrow({ where: { id: 'first-hold' } })).targetConnectedAccountId, null)
        assert.equal(await used(tx, 'b'), 14n)
        await tx.user.delete({ where: { id: 'owner' } })
        assert.equal(await tx.s3ManagedQuota.count(), 0)
        assert.equal(await tx.s3ManagedObject.count(), 0)
        assert.equal(await tx.uploadSession.count(), 0)
        throw rollback
      }), error => error === rollback)
      assert.deepEqual(await managedBytesByAccount(db, ['a', 'b']), new Map([['a', 233n], ['b', 14n]]))
    } finally {
      await db.$disconnect()
    }
  })

  test('upload publication takes the owner before the ledger, so replacement can finish holding the owner', async () => {
    Object.assign(process.env, { FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
    const { recordUsage } = await import('../src/modules/uploads/s3-multipart-space.js')
    const db = client()
    const ownerLocked = Promise.withResolvers<void>()
    const storageLocked = Promise.withResolvers<void>()
    const replace = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = 'owner' FOR UPDATE`
      ownerLocked.resolve()
      await storageLocked.promise
      await tx.compressionObject.update({ where: { id: 'journal-old' }, data: { bytes: 101n } })
      throw rollback
    }).finally(() => { ownerLocked.resolve() })
    const publish = db.$transaction(async tx => {
      await ownerLocked.promise
      await tx.$queryRaw`SELECT id FROM storage_accounts WHERE connected_account_id = 'a' FOR UPDATE`
      storageLocked.resolve()
      await recordUsage(tx, { accountId: 'a', userId: 'owner', quota: 250n, size: 7n })
      await tx.uploadSession.update({ where: { id: 'first-hold' }, data: { status: 'completed' } })
      await tx.file.create({ data: { id: 'first-hold', userId: 'owner', connectedAccountId: 'a', provider: 's3',
        providerFileId: 'uploaded', name: 'uploaded', mimeType: 'image/png', sizeBytes: 7n } })
      assert.equal(await used(tx), 233n)
      throw rollback
    }).finally(() => { storageLocked.resolve() })
    try {
      for (const outcome of await Promise.allSettled([replace, publish])) assert.deepEqual(outcome, { status: 'rejected', reason: rollback })
      assert.equal(await used(db), 233n)
    } finally {
      await db.$disconnect()
    }
  })

  test('concurrent cap checks serialize with the reservation that commits first', async () => {
    const db = client()
    const reserved = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reserve = async (tx: Prisma.TransactionClient, id: string) => {
      const quota = await lockManagedQuota(tx, 'a')
      if (!quota || !await fitsManagedQuota(tx, { accountId: 'a', size: 17n, ...quota })) return false
      await tx.uploadSession.create({ data: { id, userId: 'owner', targetConnectedAccountId: 'a', status: 's3_busy',
        fileName: 'file', mimeType: 'image/png', sizeBytes: 17n, expectedSha256: 'e'.repeat(64) } })
      return true
    }
    const first = db.$transaction(async tx => {
      assert.equal(await reserve(tx, 'winner'), true)
      reserved.resolve()
      await release.promise
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
    try {
      await Promise.race([first, reserved.promise])
      assert.equal(await used(db), 233n, 'uncommitted reservation is invisible to routing')
      const second = db.$transaction(tx => reserve(tx, 'loser'), { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
      release.resolve()
      await first
      assert.equal(await second, false)
      assert.equal(await used(db), 250n)
    } finally {
      release.resolve()
      await first.catch(() => undefined)
      await db.uploadSession.deleteMany({ where: { id: { in: ['winner', 'loser'] } } })
      await db.$disconnect()
    }
  })
})
