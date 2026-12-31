import assert from 'node:assert/strict'
import { once } from 'node:events'
import { onTestFinished, test } from 'bun:test'
import type { ArchiveJob, Prisma } from '@prisma/client'
import express from 'express'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

function replace(object: object, key: string, value: unknown) {
  const original = Reflect.get(object, key)
  Reflect.set(object, key, value)
  onTestFinished(() => { Reflect.set(object, key, original) })
}

test('lost archive PUT responses retain one declaration across retries and expired leases', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const { archiveRouter } = await import('../src/modules/archive/control.js')
  const { errorMiddleware } = await import('../src/middleware/error.middleware.js')
  const { sourceVersion } = await import('../src/modules/media/version.js')
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const { encryptText } = await import('../src/utils/crypto.js')
  const digest = 'ab'.repeat(32)
  const file = { id: 'file', userId: 'owner', provider: 's3', connectedAccountId: 'account', providerFileId: 'source',
    checksum: 'etag', sizeBytes: 1n, mimeType: 'text/plain', name: 'file.txt', contentSha256: digest, pendingSha256: null }
  const job: ArchiveJob = { id: 'job', userId: 'owner', accountId: 'account', totalBytes: 1n,
    sources: [{ id: file.id, name: file.name, version: sourceVersion(file), digest }], status: 'running',
    availableAt: new Date(0), expiresAt: new Date(Date.now() + 600_000), leaseUntil: new Date(Date.now() + 60_000),
    attempts: 1, leaseHash: tokenHash('initial'), digest: null, outputBytes: null,
    verifiedEtag: null, verifiedVersion: null, verifiedModifiedAt: null }
  let reservations = 0
  const locks: string[] = []
  replace(prisma, '$transaction', async (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => await run(prisma))
  replace(prisma, '$queryRaw', async (sql: TemplateStringsArray | Prisma.Sql, ...values: string[]) => {
    if ('sql' in sql) {
      assert.match(sql.sql, /s3_managed_quotas/)
      locks.push('ledger')
      return [{ accountId: 'account', bytes: '0' }]
    }
    const query = sql.join('?')
    assert.match(query, /FOR UPDATE/)
    if (query.includes('FROM archive_jobs')) {
      assert.deepEqual(values, [job.id, job.userId, job.accountId])
      locks.push('archive')
    } else {
      assert.match(query, /FROM storage_accounts/)
      assert.deepEqual(values, [job.accountId])
      locks.push('storage')
    }
    return [{ id: 'account' }]
  })
  replace(prisma.s3StorageConfig, 'findFirst', async () => ({ quotaBytes: 64n }))
  replace(prisma.s3StorageConfig, 'findFirstOrThrow', async () => {
    assert.equal(job.digest, digest)
    assert.equal(job.outputBytes, 64n)
    return { bucket: 'bucket', region: 'us-east-1', endpoint: 'https://s3.example.test', forcePathStyle: true,
      accessKeyIdEncrypted: encryptText('test'), secretAccessKeyEncrypted: encryptText('test') }
  })
  replace(prisma.file, 'findMany', async () => [file])
  function matches(where: Prisma.ArchiveJobWhereInput): boolean {
    if (where.OR !== undefined && !where.OR.some(matches)) return false
    const fields = ['id', 'userId', 'leaseHash', 'status', 'digest', 'outputBytes', 'availableAt', 'leaseUntil', 'expiresAt'] as const
    return fields.every(field => {
      const expected = where[field]
      if (expected === undefined) return true
      const actual = job[field]
      if (expected instanceof Date) return actual instanceof Date && actual.getTime() === expected.getTime()
      if (expected !== null && typeof expected === 'object') {
        if (!(actual instanceof Date)) return false
        if ('gt' in expected && expected.gt instanceof Date && actual <= expected.gt) return false
        if ('lte' in expected && expected.lte instanceof Date && actual > expected.lte) return false
        return true
      }
      return actual === expected
    })
  }
  replace(prisma.archiveJob, 'findFirst', async ({ where }: { where: Prisma.ArchiveJobWhereInput }) => matches(where) ? { ...job } : null)
  replace(prisma.archiveJob, 'updateMany', async ({ where, data }: { where: Prisma.ArchiveJobWhereInput; data: Prisma.ArchiveJobUpdateManyMutationInput }) => {
    if (!matches(where)) return { count: 0 }
    if (data.digest !== undefined) reservations++
    const { attempts, ...patch } = data
    Object.assign(job, patch)
    if (typeof attempts === 'number') job.attempts = attempts
    else if (typeof attempts?.increment === 'number') job.attempts += attempts.increment
    return { count: 1 }
  })
  const app = express().use(express.json()).use(archiveRouter({ workerId: 'worker', ownerId: 'owner', credentialHash: '', tasks: [] })).use(errorMiddleware)
  const server = app.listen(0, '127.0.0.1')
  onTestFinished(() => { server.close() })
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const post = (path: string, body: object, lease?: string) => fetch(`http://127.0.0.1:${address.port}/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(lease === undefined ? {} : { 'x-transfer-lease': lease }) },
    body: JSON.stringify(body),
  })

  const declaration = { bytes: 64, digest }
  const signed = await post('sign', declaration, 'initial')
  assert.equal(signed.status, 200)
  const first = await signed.json() as { url: string; headers: Record<string, string> }
  assert.equal(first.headers['if-none-match'], '*')
  assert.deepEqual(locks, ['storage', 'archive', 'ledger'])
  const horizon = job.leaseUntil?.getTime()
  assert.equal((await post('release', {}, 'initial')).status, 204)
  assert.equal(job.leaseUntil?.getTime(), horizon)

  job.availableAt = new Date(0)
  const retried = await post('claim', {})
  assert.equal(retried.status, 200)
  const { lease } = await retried.json() as { lease: string }
  assert.equal((await post('sign', declaration, 'initial')).status, 409)
  assert.equal((await post('sign', { ...declaration, digest: 'cd'.repeat(32) }, lease)).status, 409)
  const same = await post('sign', declaration, lease)
  assert.equal(same.status, 200)
  const second = await same.json() as { url: string }
  assert.equal(new URL(first.url).pathname, new URL(second.url).pathname)
  assert.equal(reservations, 1)
  assert.deepEqual(locks, ['storage', 'archive', 'ledger'])

  job.leaseUntil = new Date(0)
  const claimedAfterExpiry = await post('claim', {})
  assert.equal(claimedAfterExpiry.status, 200)
  const third = await claimedAfterExpiry.json() as { lease: string }
  assert.equal((await post('sign', declaration, lease)).status, 409)
  assert.equal((await post('sign', declaration, third.lease)).status, 200)
  job.leaseUntil = new Date(0)
  assert.equal((await post('claim', {})).status, 204)
  assert.equal(job.status, 'failed')
  assert.equal(job.digest, digest)
  assert.equal(job.outputBytes, 64n)
})
