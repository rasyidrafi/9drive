import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Prisma } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { sweepExpiredUploads, startExpirySweep } = require('../src/modules/uploads/upload-expiry.js') as typeof import('../src/modules/uploads/upload-expiry.js')

function mockSessionMethod(name: 'findMany' | 'updateMany', replacement: (...args: never[]) => unknown) {
  const original = prisma.uploadSession[name]
  Reflect.set(prisma.uploadSession, name, replacement)
  onTestFinished(() => { Reflect.set(prisma.uploadSession, name, original) })
}

test('expiry drains multiple bounded pages with parallel cleanup, skips failures and does not overlap', async () => {
  const timer = startExpirySweep()
  assert.equal(timer.hasRef(), false)
  clearInterval(timer)

  const rows = Array.from({ length: 110 }, (_, i) => ({ id: String(i).padStart(3, '0'), status: 's3_multipart' }))
  const queries: Prisma.UploadSessionFindManyArgs[] = []
  mockSessionMethod('findMany', async (args: Prisma.UploadSessionFindManyArgs) => {
    queries.push(args)
    const id = args.where?.id as Prisma.StringFilter | undefined
    return rows.filter(row => id?.gt === undefined || row.id > id.gt).slice(0, args.take)
  })
  const parallel = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let active = 0
  let maxActive = 0
  const attempted: string[] = []
  mockSessionMethod('updateMany', async ({ where }: Prisma.UploadSessionUpdateManyArgs) => {
    assert.equal(typeof where?.id, 'string')
    active++
    maxActive = Math.max(maxActive, active)
    attempted.push(String(where?.id))
    if (active === 4) parallel.resolve()
    await gate.promise
    active--
    throw new Error('private provider failure detail')
  })
  const warnings: string[] = []
  const warn = console.warn
  console.warn = message => { warnings.push(message) }
  try {
    const running = sweepExpiredUploads()
    await parallel.promise
    await sweepExpiredUploads()
    assert.equal(queries.length, 1)
    gate.resolve()
    await running
    assert.equal(maxActive, 4)
    assert.equal(queries.length, 4, 'bound DB pages per pass')
    assert.deepEqual(attempted, rows.slice(0, 100).map(({ id }) => id))
    assert.deepEqual(warnings.map(line => JSON.parse(line)), [{ event: 'multipart_expiry_failed', failures: 100 }])
    const query = queries[0]!
    const [inactive, stranded] = query.where?.OR ?? []
    assert.deepEqual(inactive?.status, { in: ['s3_multipart', 's3_busy', 'canceled'] })
    assert.equal(query.where?.cancelRequestedAt, null)
    assert.equal(query.take, 25)
    assert.deepEqual(stranded?.status, { in: ['s3_multipart', 's3_busy'] })
    assert.equal(stranded?.s3UploadId, null)
    const expiry = (inactive?.s3UpdatedAt as { lt: Date }).lt
    const lease = (stranded?.s3UpdatedAt as { lt: Date }).lt
    assert.equal(lease.getTime() - expiry.getTime(), 48 * 3600_000 - 15 * 60_000)

    await sweepExpiredUploads()
    assert.deepEqual(queries[4]?.where?.id, { gt: '099' })
    assert.deepEqual(attempted, rows.map(({ id }) => id))
  } finally {
    gate.resolve()
    console.warn = warn
  }
})

test('aborting a sweep dispatches no additional rows and resumes from its last attempted ID', async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: String(i).padStart(3, '0'), status: 's3_multipart' }))
  const queries: Prisma.UploadSessionFindManyArgs[] = []
  mockSessionMethod('findMany', async (args: Prisma.UploadSessionFindManyArgs) => {
    queries.push(args)
    return queries.length === 1 ? rows : []
  })
  const deadline = new AbortController()
  const gate = Promise.withResolvers<void>()
  let claims = 0
  mockSessionMethod('updateMany', async () => {
    if (++claims === 4) {
      deadline.abort()
      gate.resolve()
    }
    await gate.promise
    throw new Error('private provider failure detail')
  })
  await sweepExpiredUploads(deadline.signal)
  assert.equal(claims, 4)
  assert.equal(queries.length, 1)
  await sweepExpiredUploads()
  assert.deepEqual(queries[1]?.where?.id, { gt: '003' })
  await sweepExpiredUploads()
  assert.equal(queries[2]?.where?.id, undefined)
})
