import { describe, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

// This suite deliberately needs an explicitly supplied, migrated disposable
// MySQL database; it never falls back to the application's DATABASE_URL.
const url = process.env.MEDIA_SCHEDULER_TEST_URL

async function schedulerFixture() {
  const db = new URL(url!)
  assert.equal(db.protocol, 'mysql:')
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname))
  assert.match(db.pathname, /^\/media_scheduler_test\w*$/)
  assert.equal(db.search, '')
  Object.assign(process.env, {
    DATABASE_URL: url, FRONTEND_URL: 'http://localhost', JWT_ACCESS_SECRET: 'fixture'.repeat(5),
    TOKEN_ENCRYPTION_KEY: 'fixture'.repeat(5), MEDIA_WORKER_TOKEN: 'fixture-builtin-secret',
  })
  const { prisma } = require('../src/config/prisma.js')
  const { heartbeat } = require('../src/modules/media/auth.js')
  const { enqueue } = require('../src/modules/media/queue.js')
  const { leaseDigest } = require('../src/modules/media/types.js')
  const { claim, renew, fail, checkLease, resetFailures } = require('../src/modules/media/scheduler.js')
  const builtin = { id: 'builtin', userId: null }
  const users: string[] = []

  async function owner(route = 'any') {
    const id = randomUUID()
    users.push(id)
    await prisma.user.create({ data: { id, name: 'Fixture', email: `${id}@invalid.test`, passwordHash: 'fixture', role: 'admin' } })
    const account = await prisma.connectedAccount.create({ data: {
      userId: id, provider: 's3', providerAccountId: randomUUID(), email: 'fixture@invalid.test', scopes: [],
    } })
    await prisma.mediaPolicy.create({ data: { userId: id, imageRouting: route, videoRouting: route } })
    return { id, accountId: account.id }
  }

  async function worker(userId: string, capacity = 1, types = ['image/jpeg', 'video/mp4']) {
    const row = await prisma.registeredWorker.create({ data: {
      userId, name: 'Fixture worker', grants: [{ task: 'image.thumbnail' }, { task: 'video.thumbnail' }],
      maxConcurrency: capacity, status: 'active', credentialHash: leaseDigest(randomUUID()),
    } })
    const identity = { id: row.id, userId }
    await heartbeat({ worker: identity, capacity, formats: types })
    return identity
  }

  async function job(who: { id: string; accountId: string }, priority = 10, mimeType = 'image/jpeg') {
    const file = await prisma.file.create({ data: {
      userId: who.id, connectedAccountId: who.accountId, provider: 's3', providerFileId: randomUUID(),
      name: 'fixture', mimeType, sizeBytes: 123n, checksum: 'original',
    } })
    const queued = await enqueue({ file, priority })
    assert.ok(queued)
    return { file, job: queued }
  }

  async function old(jobId: string, minutes = 10) {
    const time = new Date(Date.now() - minutes * 60_000)
    await prisma.mediaJob.update({ where: { id: jobId }, data: { availableAt: time, createdAt: time } })
  }
  async function since(id: string, seconds: number) {
    await prisma.registeredWorker.update({ where: { id }, data: { mediaOnlineSince: new Date(Date.now() - seconds * 1000) } })
  }
  async function cleanup() {
    if (users.length) await prisma.user.deleteMany({ where: { id: { in: users.splice(0) } } })
    await prisma.mediaRuntime.deleteMany({ where: { id: 'builtin' } })
  }
  async function builtinOnline(capacity = 1, types = ['image/jpeg', 'video/mp4']) {
    await heartbeat({ worker: builtin, capacity, formats: types })
  }
  async function builtinSince(seconds: number, capacity = 1) {
    const original = Date.now
    const now = original()
    try {
      Date.now = () => now - (seconds + 60) * 1000
      await builtinOnline(capacity)
      Date.now = () => now - seconds * 1000
      await builtinOnline(capacity)
    } finally { Date.now = original }
  }
  onTestFinished(async () => { await cleanup(); await prisma.$disconnect() })

  return {
    owner,
    worker,
    builtinOnline,
    job,
    old,
    claim,
    builtin,
    since,
    prisma,
    heartbeat,
    builtinSince,
    leaseDigest,
    renew,
    enqueue,
    fail,
    checkLease,
    resetFailures,
  }
}

describe.skipIf(!url)('media scheduler MySQL integration', () => {
  test('preference applies again to old jobs when an external worker returns', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, builtinOnline, job, old, claim, builtin } = fixture
    const who = await owner('prefer-external')
    const external = await worker(who.id)
    await builtinOnline()
    const queued = await job(who)
    await old(queued.job.id)
    assert.equal(await claim(builtin), null)
    const acquired = await claim(external)
    assert.equal(acquired?.id, queued.job.id)
    assert.equal(await claim(builtin), null)
  }, 30_000)

  test('strict policies wait, while stale, paused, incompatible and cooled workers do not block fallback', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, builtinOnline, job, old, since, prisma, claim, builtin, heartbeat } = fixture
    const who = await owner('external-only')
    const external = await worker(who.id)
    await builtinOnline()
    const queued = await job(who)
    await old(queued.job.id)
    await since(external.id, 100)
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { mediaHeartbeatAt: new Date(Date.now() - 60_000) } })
    assert.equal(await claim(builtin), null)
    await prisma.mediaPolicy.update({ where: { userId: who.id }, data: { imageRouting: 'prefer-external' } })
    let acquired = await claim(builtin)
    assert.equal(acquired?.id, queued.job.id)
    await prisma.mediaJob.update({ where: { id: queued.job.id }, data: { status: 'queued', attempt: 0, workerId: null, leaseHash: null, leaseExpiresAt: null } })
    await heartbeat({ worker: external, capacity: 1, formats: ['video/mp4'] })
    acquired = await claim(builtin)
    assert.equal(acquired?.id, queued.job.id)
    await prisma.mediaJob.update({ where: { id: queued.job.id }, data: { status: 'queued', attempt: 0, workerId: null, leaseHash: null, leaseExpiresAt: null } })
    await heartbeat({ worker: external, capacity: 1, formats: ['image/jpeg'] })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { status: 'paused' } })
    acquired = await claim(builtin)
    assert.equal(acquired?.id, queued.job.id)
    await prisma.mediaJob.update({ where: { id: queued.job.id }, data: { status: 'queued', attempt: 0, workerId: null, leaseHash: null, leaseExpiresAt: null } })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { status: 'active', mediaCooldownUntil: new Date(Date.now() + 30_000) } })
    acquired = await claim(builtin)
    assert.equal(acquired?.id, queued.job.id)
    await prisma.mediaPolicy.update({ where: { userId: who.id }, data: { imageRouting: 'built-in-only' } })
    await prisma.mediaJob.update({ where: { id: queued.job.id }, data: { status: 'queued', attempt: 0, workerId: null, leaseHash: null, leaseExpiresAt: null } })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { mediaCooldownUntil: null } })
    assert.equal(await claim(external), null)
  }, 30_000)

  test('saturation has a bounded wait and never preempts an existing lease', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, builtinOnline, job, old, claim, builtin, since, prisma } = fixture
    const who = await owner('prefer-external')
    const external = await worker(who.id)
    await builtinOnline()
    const first = await job(who, 50)
    const second = await job(who, 10)
    await old(second.job.id)
    const live = await claim(external)
    assert.ok(live)
    assert.equal(await claim(builtin), null)
    await since(external.id, 31)
    const fallback = await claim(builtin)
    assert.ok(fallback)
    assert.notEqual(fallback.id, live.id)
    assert.deepEqual(new Set([fallback.id, live.id]), new Set([first.job.id, second.job.id]))
    assert.equal((await prisma.mediaJob.findUnique({ where: { id: live.id } })).status, 'leased')
  }, 30_000)

  test('prefer-built-in also has grace, bounded saturation and strict disabled policy', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, builtinSince, job, old, claim, builtin, prisma } = fixture
    const who = await owner('prefer-built-in')
    const external = await worker(who.id)
    await builtinSince(0)
    const first = await job(who, 50)
    const second = await job(who, 10)
    await old(first.job.id)
    await old(second.job.id)
    assert.equal(await claim(external), null)
    const live = await claim(builtin)
    assert.ok(live)
    assert.equal(await claim(external), null)
    await builtinSince(31)
    const fallback = await claim(external)
    assert.ok(fallback)
    assert.notEqual(fallback.id, live.id)
    await prisma.mediaJob.updateMany({ where: { fileId: { in: [first.file.id, second.file.id] } },
      data: { status: 'queued', attempt: 0, workerId: null, leaseHash: null, leaseExpiresAt: null } })
    await prisma.mediaPolicy.update({ where: { userId: who.id }, data: { imageEnabled: false } })
    assert.equal(await claim(external), null)
    assert.equal(await claim(builtin), null)
  }, 30_000)

  test('only exact reported MIME types are eligible', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, heartbeat } = fixture
    const who = await owner('external-only')
    const external = await worker(who.id, 1, ['image/*', 'image.thumbnail', '*/*'])
    await job(who)
    assert.equal(await claim(external), null)
    await heartbeat({ worker: external, capacity: 1, formats: ['image/jpeg'] })
    assert.ok(await claim(external))
  }, 30_000)

  test('preference is scoped by MIME and ignores mixed AI grants', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, builtinOnline, job, claim, builtin, prisma } = fixture
    const who = await owner('prefer-external')
    const external = await worker(who.id, 1, ['image/jpeg'])
    await builtinOnline(1, ['image/jpeg', 'image/png'])
    const jpeg = await job(who, 100, 'image/jpeg')
    const png = await job(who, 50, 'image/png')
    assert.equal((await claim(builtin))?.id, png.job.id)
    await prisma.mediaJob.update({ where: { id: png.job.id }, data: {
      status: 'completed', leaseHash: null, leaseExpiresAt: null,
    } })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: {
      grants: [{ task: 'image.thumbnail' }, { task: 'image.classification', modelId: 'unrelated' }],
    } })
    assert.equal((await claim(builtin))?.id, jpeg.job.id)
  }, 30_000)

  test('concurrent claims respect per-worker capacity, owner and job uniqueness', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, prisma } = fixture
    const one = await owner('any')
    const two = await owner('any')
    const first = await worker(one.id, 1)
    const second = await worker(one.id, 1)
    const isolated = await worker(two.id, 1)
    const oneJob = await job(one)
    const results = await Promise.all([claim(first), claim(first), claim(second), claim(isolated)])
    assert.equal(results.filter(Boolean).length, 1)
    assert.equal(results.find(Boolean)?.id, oneJob.job.id)
    await job(one)
    await job(one)
    const raced = await Promise.all(Array.from({ length: 6 }, () => claim(first)))
    const active = await prisma.mediaJob.count({ where: { workerId: first.id, status: 'leased' } })
    assert.ok(active <= 1)
    assert.ok(raced.filter(Boolean).length <= 1)
  }, 30_000)

  test('the built-in reserves one video and three still slots', async () => {
    const fixture = await schedulerFixture()
    const { owner, builtinOnline, job, claim, builtin } = fixture
    const who = await owner()
    await builtinOnline(4)
    await job(who, 100, 'video/mp4')
    await job(who, 100, 'video/mp4')
    for (let i = 0; i < 4; i++) await job(who, 50)
    const jobs = await Promise.all(Array.from({ length: 5 }, () => claim(builtin)))
    assert.equal(jobs.filter(job => job?.task === 'video.thumbnail').length, 1)
    assert.equal(jobs.filter(job => job?.task === 'image.thumbnail').length, 3)
    assert.equal(jobs.filter(job => job === null).length, 1)
  }, 30_000)

  test('built-in capacity is global across owners under concurrent claims', async () => {
    const fixture = await schedulerFixture()
    const { owner, builtinOnline, job, claim, builtin } = fixture
    const first = await owner('built-in-only')
    const second = await owner('built-in-only')
    await builtinOnline(2)
    await Promise.all([job(first), job(first), job(second), job(second)])
    const results = await Promise.all(Array.from({ length: 6 }, () => claim(builtin)))
    assert.equal(results.filter(Boolean).length, 2)
    assert.equal(new Set(results.filter(Boolean).map((result: any) => result.id)).size, 2)
  }, 30_000)

  test('lease ownership, revocation and source replacement are rechecked', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, prisma, leaseDigest, renew } = fixture
    const who = await owner()
    const other = await owner()
    const external = await worker(who.id)
    const stranger = await worker(other.id)
    const queued = await job(who)
    const acquired = await claim(external)
    assert.ok(acquired)
    const stored = await prisma.mediaJob.findUnique({ where: { id: acquired.id } })
    assert.equal(stored.leaseHash, leaseDigest(acquired.lease))
    assert.notEqual(stored.leaseHash, acquired.lease)
    await assert.rejects(renew({ worker: external, id: acquired.id, lease: 'wrong' }), { code: 'LEASE_STALE' })
    await assert.rejects(renew({ worker: stranger, id: acquired.id, lease: acquired.lease }), { code: 'LEASE_STALE' })
    const extended = await renew({ worker: external, id: acquired.id, lease: acquired.lease })
    assert.ok(extended.getTime() > Date.now() + 55_000)
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { status: 'revoked' } })
    await assert.rejects(renew({ worker: external, id: acquired.id, lease: acquired.lease }), { code: 'MEDIA_AUTH_INVALID' })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { status: 'active' } })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { grants: [{ task: 'video.thumbnail' }] } })
    await assert.rejects(renew({ worker: external, id: acquired.id, lease: acquired.lease }), { code: 'MEDIA_AUTH_INVALID' })
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { grants: [{ task: 'image.thumbnail' }] } })
    await prisma.file.update({ where: { id: queued.file.id }, data: { checksum: 'replacement' } })
    await assert.rejects(renew({ worker: external, id: acquired.id, lease: acquired.lease }), { code: 'LEASE_STALE' })
  }, 30_000)

  test('superseded queued sources do not block new work and can become current again', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, prisma, enqueue, claim } = fixture
    const who = await owner()
    const external = await worker(who.id)
    const original = await job(who, 100)
    const changed = await prisma.file.update({ where: { id: original.file.id }, data: { checksum: 'replacement' } })
    const replacement = await enqueue({ file: changed, priority: 10 })
    const lease = await claim(external)
    assert.equal(lease?.id, replacement.id)
    await prisma.mediaJob.update({ where: { id: lease.id }, data: {
      status: 'completed', workerId: external.id, leaseHash: null, leaseExpiresAt: null,
    } })
    await prisma.file.update({ where: { id: original.file.id }, data: { checksum: 'original' } })
    assert.equal((await claim(external))?.id, original.job.id)
  }, 30_000)

  test('video leases are three minutes and built-in failures trigger cooldown', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, renew, builtinOnline, builtin, fail, prisma } = fixture
    const who = await owner()
    const external = await worker(who.id)
    const video = await job(who, 100, 'video/mp4')
    const acquired = await claim(external)
    assert.equal(acquired?.id, video.job.id)
    assert.ok(new Date(acquired.expiresAt).getTime() > Date.now() + 175_000)
    assert.ok((await renew({ worker: external, id: acquired.id, lease: acquired.lease })).getTime() > Date.now() + 175_000)
    await builtinOnline()
    await job(who)
    const builtInLease = await claim(builtin)
    assert.ok(builtInLease)
    await fail({ worker: builtin, id: builtInLease.id, lease: builtInLease.lease, code: 'WORKER_FAILED' })
    const state = await prisma.mediaRuntime.findUnique({ where: { id: 'builtin' } })
    assert.equal(state.failures, 1)
    assert.ok(state.cooldownUntil > new Date())
    await job(who)
    assert.equal(await claim(builtin), null)
  }, 30_000)

  test('expired work retries, old leases fail and the third failure is terminal', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, prisma, renew, fail } = fixture
    const who = await owner()
    const first = await worker(who.id)
    const second = await worker(who.id)
    const queued = await job(who)
    const lease1 = await claim(first)
    assert.ok(lease1)
    await prisma.mediaJob.update({ where: { id: lease1.id }, data: { leaseExpiresAt: new Date(Date.now() - 6_000) } })
    const lease2 = await claim(second)
    assert.equal(lease2?.id, queued.job.id)
    assert.notEqual(lease1.lease, lease2.lease)
    await assert.rejects(renew({ worker: first, id: lease1.id, lease: lease1.lease }), { code: 'LEASE_STALE' })
    await fail({ worker: second, id: lease2.id, lease: lease2.lease, code: 'WORKER_FAILED' })
    let row = await prisma.mediaJob.findUnique({ where: { id: lease2.id } })
    assert.equal(row.status, 'queued')
    assert.equal(row.attempt, 2)
    assert.ok(row.availableAt.getTime() > Date.now() + 8_000)
    const cooled = await prisma.registeredWorker.findUnique({ where: { id: second.id } })
    assert.ok(cooled.mediaCooldownUntil > new Date())
    await prisma.mediaJob.update({ where: { id: lease2.id }, data: { availableAt: new Date(Date.now() - 1000) } })
    const lease3 = await claim(first)
    assert.equal(lease3?.id, queued.job.id)
    await fail({ worker: first, id: lease3.id, lease: lease3.lease, code: 'WORKER_FAILED' })
    row = await prisma.mediaJob.findUnique({ where: { id: lease3.id } })
    assert.deepEqual([row.status, row.attempt, row.errorCode, row.leaseHash], ['failed', 3, 'WORKER_FAILED', null])
  }, 30_000)

  test('recovery skips a locked worker and also recovers work after worker deletion', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, prisma } = fixture
    const who = await owner()
    const first = await worker(who.id)
    const second = await worker(who.id)
    const queued = await job(who)
    const lease = await claim(first)
    assert.ok(lease)
    await prisma.mediaJob.update({ where: { id: lease.id }, data: { leaseExpiresAt: new Date(Date.now() - 6_000) } })
    let unlock!: () => void
    let locked!: () => void
    const release = new Promise<void>(resolve => { unlock = resolve })
    const ready = new Promise<void>(resolve => { locked = resolve })
    const holding = prisma.$transaction(async (tx: any) => {
      await tx.$queryRaw`SELECT id FROM workers WHERE id = ${first.id} FOR UPDATE`
      locked()
      await release
    }, { timeout: 10_000 })
    await ready
    try {
      const start = Date.now()
      assert.equal(await claim(second), null)
      assert.ok(Date.now() - start < 2_000, 'recovery should not wait for the locked worker')
    } finally { unlock(); await holding }
    await prisma.registeredWorker.delete({ where: { id: first.id } })
    assert.equal((await claim(second))?.id, queued.job.id)
  }, 30_000)

  test('successful publication can reset worker failure streak in its transaction', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, claim, prisma, checkLease, resetFailures } = fixture
    const who = await owner()
    const external = await worker(who.id)
    await job(who)
    const lease = await claim(external)
    assert.ok(lease)
    await prisma.registeredWorker.update({ where: { id: external.id }, data: { mediaFailures: 2, mediaCooldownUntil: new Date(Date.now() - 1000) } })
    await prisma.$transaction(async (tx: any) => { await checkLease(tx, { worker: external, id: lease.id, lease: lease.lease }); await resetFailures(tx, external) })
    const row = await prisma.registeredWorker.findUnique({ where: { id: external.id } })
    assert.equal(row.mediaFailures, 0)
    assert.equal(row.mediaCooldownUntil, null)
  }, 30_000)

  test('aging eventually promotes backfill above a newer visible job', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, job, old, claim } = fixture
    const who = await owner()
    const external = await worker(who.id)
    const backfill = await job(who, 10)
    const visible = await job(who, 100)
    await old(backfill.job.id, 50)
    const lease = await claim(external)
    assert.equal(lease?.id, backfill.job.id)
    assert.notEqual(lease?.id, visible.job.id)
  }, 30_000)

  test('a bounded blocked page does not starve another owner', async () => {
    const fixture = await schedulerFixture()
    const { owner, worker, builtinOnline, job, claim, builtin } = fixture
    const blocked = await owner('prefer-external')
    const ready = await owner('built-in-only')
    await worker(blocked.id)
    await builtinOnline()
    for (let n = 0; n < 64; n++) await job(blocked, 100)
    const wanted = await job(ready, 10)
    assert.equal(await claim(builtin), null)
    assert.equal((await claim(builtin))?.id, wanted.job.id)
  }, 30_000)
})
