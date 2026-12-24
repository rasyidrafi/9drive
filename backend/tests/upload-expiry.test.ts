import { test } from 'node:test'
import assert from 'node:assert/strict'
Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = require('../src/config/prisma.js')
const { sweepExpiredUploads, startExpirySweep } = require('../src/modules/uploads/upload-expiry.js')

test('expiry is non-overlapping, inactive multipart only and does not block shutdown', async () => {
  const timer = startExpirySweep()
  assert.equal(timer.hasRef(), false)
  clearInterval(timer)
  let calls = 0
  let query: any
  Reflect.set(prisma.uploadSession, 'findMany', async (args: any) => {
    calls++
    query = args
    return calls === 1 ? Array.from({ length: 25 }, (_, i) => ({ id: String(i), status: 's3_multipart' })) : []
  })
  let claims = 0
  Reflect.set(prisma.uploadSession, 'updateMany', async () => {
    claims++
    throw new Error('private failure detail')
  })
  const warnings: string[] = []
  const warn = console.warn
  console.warn = message => { warnings.push(message) }
  try {
    await Promise.all([sweepExpiredUploads(), sweepExpiredUploads()])
  } finally { console.warn = warn }
  assert.equal(calls, 1)
  assert.equal(claims, 25)
  assert.deepEqual(warnings.map(line => JSON.parse(line)), [{ event: 'multipart_expiry_failed', failures: 25 }])
  assert.deepEqual(query.where.status.in, ['s3_multipart', 's3_busy'])
  assert.ok(Date.now() - query.where.s3UpdatedAt.lt.getTime() >= 48 * 3600_000)
  assert.equal(query.take, 25)
  await sweepExpiredUploads()
  assert.deepEqual(query.where.id, { gt: '24' })
  await sweepExpiredUploads()
  assert.equal(query.where.id, undefined)
})
