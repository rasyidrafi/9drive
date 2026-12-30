import { test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../src/config/prisma.js')
const { authenticateTransferWorker, configuredTransferTasks, authorizeVerification } = require('../src/modules/verification/remote-auth.js')

test('remote transfer requires explicit, valid task configuration', () => {
  assert.deepEqual(configuredTransferTasks(undefined), [])
  assert.deepEqual(configuredTransferTasks('image.transfer,video.transfer'), ['image.transfer', 'video.transfer'])
  assert.deepEqual(configuredTransferTasks('image.transfer,unknown'), [])
  assert.deepEqual(configuredTransferTasks('image.transfer,image.transfer'), [])
})

test('publication holds owner and worker locks while checking the pinned credential and grants', async () => {
  const oldPin = process.env.TRANSFER_REMOTE_WORKER_ID
  const oldTasks = process.env.TRANSFER_REMOTE_TASKS
  process.env.TRANSFER_REMOTE_WORKER_ID = 'worker'
  process.env.TRANSFER_REMOTE_TASKS = 'image.transfer'
  const pinned = { workerId: 'worker', ownerId: 'owner', credentialHash: 'hash', tasks: ['image.transfer'] }
  const locks: string[] = []
  let row: any = { processingGrants: ['image.rendition'] }
  let where: any
  const tx = { $queryRaw: async (parts: TemplateStringsArray) => { locks.push(parts.join('?')) },
    registeredWorker: { findFirst: async (args: any) => { where = args.where; return row } } }
  try {
    assert.equal(await authorizeVerification(tx, { pinned, ownerId: 'owner' }), true)
    assert.equal(locks.length, 2)
    assert.match(locks[0], /users.*FOR UPDATE/)
    assert.match(locks[1], /workers.*FOR UPDATE/)
    assert.equal(where.credentialHash, 'hash')
    assert.equal(where.userId, 'owner')
    assert.equal(where.user.status, 'active')
    row = { processingGrants: [] }
    assert.equal(await authorizeVerification(tx, { pinned, ownerId: 'owner' }), false)
    row = null
    assert.equal(await authorizeVerification(tx, { pinned, ownerId: 'owner' }), false)
    assert.equal(await authorizeVerification(tx, { pinned, ownerId: 'other' }), false)
  } finally {
    if (oldPin === undefined) delete process.env.TRANSFER_REMOTE_WORKER_ID
    else process.env.TRANSFER_REMOTE_WORKER_ID = oldPin
    if (oldTasks === undefined) delete process.env.TRANSFER_REMOTE_TASKS
    else process.env.TRANSFER_REMOTE_TASKS = oldTasks
  }
})

test('remote transfer pins active worker and intersects rendition grants on every request', async () => {
  const oldFind = prisma.registeredWorker.findFirst
  const oldPin = process.env.TRANSFER_REMOTE_WORKER_ID
  const oldTasks = process.env.TRANSFER_REMOTE_TASKS
  process.env.TRANSFER_REMOTE_WORKER_ID = 'worker'
  process.env.TRANSFER_REMOTE_TASKS = 'image.transfer,video.transfer'
  let row: any = { id: 'worker', userId: 'owner', processingGrants: ['image.rendition'] }
  let where: any
  prisma.registeredWorker.findFirst = async (args: any) => { where = args.where; return row }
  try {
    assert.deepEqual(await authenticateTransferWorker('token'), { workerId: 'worker', ownerId: 'owner', tasks: ['image.transfer'] })
    assert.equal(where.id, 'worker')
    assert.equal(where.status, 'active')
    assert.equal(where.managedKey, null)
    assert.equal(where.user.status, 'active')
    row = { ...row, processingGrants: ['video.rendition'] }
    assert.deepEqual((await authenticateTransferWorker('token')).tasks, ['video.transfer'])
    row = null
    await assert.rejects(authenticateTransferWorker('token'))
    delete process.env.TRANSFER_REMOTE_WORKER_ID
    await assert.rejects(authenticateTransferWorker('token'))
  } finally {
    prisma.registeredWorker.findFirst = oldFind
    if (oldPin === undefined) delete process.env.TRANSFER_REMOTE_WORKER_ID
    else process.env.TRANSFER_REMOTE_WORKER_ID = oldPin
    if (oldTasks === undefined) delete process.env.TRANSFER_REMOTE_TASKS
    else process.env.TRANSFER_REMOTE_TASKS = oldTasks
  }
})
