import { test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, { DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })
const { prisma } = require('../src/config/prisma.js')
const { authenticateRecoveryWorker, configuredRecoveryTasks, authorizeRecoveryPublication } = require('../src/modules/recovery/remote-auth.js')

test('remote recovery requires explicit, valid task configuration', () => {
  assert.deepEqual(configuredRecoveryTasks(undefined), [])
  assert.deepEqual(configuredRecoveryTasks('image.recovery,video.recovery'), ['image.recovery', 'video.recovery'])
  assert.deepEqual(configuredRecoveryTasks('image.recovery,unknown'), [])
  assert.deepEqual(configuredRecoveryTasks('image.recovery,image.recovery'), [])
})

test('publication holds owner and worker locks while checking the pinned credential and grants', async () => {
  const oldPin = process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
  const oldTasks = process.env.MEDIA_RECOVERY_REMOTE_TASKS
  process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = 'worker'
  process.env.MEDIA_RECOVERY_REMOTE_TASKS = 'image.recovery'
  const pinned = { workerId: 'worker', ownerId: 'owner', credentialHash: 'hash', tasks: ['image.recovery'] }
  const locks: string[] = []
  let row: any = { processingGrants: ['image.rendition'] }
  let where: any
  const tx = { $queryRaw: async (parts: TemplateStringsArray) => { locks.push(parts.join('?')) },
    registeredWorker: { findFirst: async (args: any) => { where = args.where; return row } } }
  try {
    assert.equal(await authorizeRecoveryPublication(tx, { pinned, ownerId: 'owner' }), true)
    assert.equal(locks.length, 2)
    assert.match(locks[0], /users.*FOR UPDATE/)
    assert.match(locks[1], /workers.*FOR UPDATE/)
    assert.equal(where.credentialHash, 'hash')
    assert.equal(where.userId, 'owner')
    assert.equal(where.user.status, 'active')
    row = { processingGrants: [] }
    assert.equal(await authorizeRecoveryPublication(tx, { pinned, ownerId: 'owner' }), false)
    row = null
    assert.equal(await authorizeRecoveryPublication(tx, { pinned, ownerId: 'owner' }), false)
    assert.equal(await authorizeRecoveryPublication(tx, { pinned, ownerId: 'other' }), false)
  } finally {
    if (oldPin === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
    else process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = oldPin
    if (oldTasks === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_TASKS
    else process.env.MEDIA_RECOVERY_REMOTE_TASKS = oldTasks
  }
})

test('remote recovery pins active worker and intersects rendition grants on every request', async () => {
  const oldFind = prisma.registeredWorker.findFirst
  const oldPin = process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
  const oldTasks = process.env.MEDIA_RECOVERY_REMOTE_TASKS
  process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = 'worker'
  process.env.MEDIA_RECOVERY_REMOTE_TASKS = 'image.recovery,video.recovery'
  let row: any = { id: 'worker', userId: 'owner', processingGrants: ['image.rendition'] }
  let where: any
  prisma.registeredWorker.findFirst = async (args: any) => { where = args.where; return row }
  try {
    assert.deepEqual(await authenticateRecoveryWorker('token'), { workerId: 'worker', ownerId: 'owner', tasks: ['image.recovery'] })
    assert.equal(where.id, 'worker')
    assert.equal(where.status, 'active')
    assert.equal(where.managedKey, null)
    assert.equal(where.user.status, 'active')
    row = { ...row, processingGrants: ['video.rendition'] }
    assert.deepEqual((await authenticateRecoveryWorker('token')).tasks, ['video.recovery'])
    row = null
    await assert.rejects(authenticateRecoveryWorker('token'))
    delete process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
    await assert.rejects(authenticateRecoveryWorker('token'))
  } finally {
    prisma.registeredWorker.findFirst = oldFind
    if (oldPin === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID
    else process.env.MEDIA_RECOVERY_REMOTE_WORKER_ID = oldPin
    if (oldTasks === undefined) delete process.env.MEDIA_RECOVERY_REMOTE_TASKS
    else process.env.MEDIA_RECOVERY_REMOTE_TASKS = oldTasks
  }
})
