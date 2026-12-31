import { test, spyOn } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})
const { prisma } = await import('../src/config/prisma.js')
const { dispatch } = await import('../src/modules/workers/dispatch.js')

type JobState = { status: string; leaseExpiresAt: Date | null; result: unknown; expiresAt: Date }

async function fixture(run: (context: {
  state: { job: JobState; now: number; poll: () => JobState; realNow: () => number }
  created: Array<Record<string, unknown>>
  updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }>
  checks: { count: number }
  routingCalls: () => number
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'dispatch-renewal-'))
  const previousRoot = process.env.RENDITION_ROOT
  process.env.RENDITION_ROOT = root
  const realNow = Date.now()
  const state = {
    now: realNow,
    realNow: () => realNow,
    job: { status: 'queued', leaseExpiresAt: null, result: null, expiresAt: new Date(realNow) } as JobState,
    poll: (): JobState => state.job,
  }
  const created: Array<Record<string, unknown>> = []
  const updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = []
  const checks = { count: 0 }
  const date = spyOn(Date, 'now').mockImplementation(() => state.now)
  const routing = spyOn(prisma.workerPolicy, 'findUnique').mockResolvedValue(null)
  const raw = spyOn(prisma, '$queryRaw').mockResolvedValue([{ packet: 1_048_576n }] as never)
  const create = spyOn(prisma.processingJob, 'create').mockImplementation((async ({ data }: {
    data: Record<string, unknown>
  }) => {
    created.push(data)
    return { id: data.id }
  }) as unknown as typeof prisma.processingJob.create)
  const find = spyOn(prisma.processingJob, 'findUniqueOrThrow').mockImplementation((async () => {
    const job = state.poll()
    return { status: job.status, leaseExpiresAt: job.leaseExpiresAt, result: job.result, expiresAt: job.expiresAt }
  }) as unknown as typeof prisma.processingJob.findUniqueOrThrow)
  const update = spyOn(prisma.processingJob, 'updateMany').mockImplementation((async (args: {
    where: Record<string, unknown>; data: Record<string, unknown>
  }) => {
    updates.push(args)
    if (args.data.expiresAt instanceof Date) {
      const where = args.where as { expiresAt?: { gt?: Date; lte?: Date } }
      const current = state.job.expiresAt
      if (where.expiresAt?.gt !== undefined && current <= where.expiresAt.gt) return { count: 0 }
      if (where.expiresAt?.lte !== undefined && current > where.expiresAt.lte) return { count: 0 }
      state.job = { ...state.job, expiresAt: args.data.expiresAt }
      return { count: 1 }
    }
    return { count: 1 }
  }) as unknown as typeof prisma.processingJob.updateMany)
  try {
    await run({ state, created, updates, checks, routingCalls: () => routing.mock.calls.length })
  } finally {
    update.mockRestore(); find.mockRestore(); create.mockRestore(); raw.mockRestore(); routing.mockRestore(); date.mockRestore()
    if (previousRoot === undefined) delete process.env.RENDITION_ROOT
    else process.env.RENDITION_ROOT = previousRoot
    await rm(root, { recursive: true, force: true })
  }
}

const options = (check: () => Promise<boolean>) => ({
  userId: 'owner', task: 'people.grouping', params: { request: {} },
  signal: new AbortController().signal, check,
})

test('producer does not renew a job inside its initial TTL while keeping authority and route checks', async () => {
  await fixture(async ({ state, created, updates, checks, routingCalls }) => {
    const base = state.now
    state.job = { status: 'leased', leaseExpiresAt: new Date(base + 120_000), result: null, expiresAt: new Date(base + 150_000) }
    let polls = 0
    state.poll = () => {
      polls++
      state.now = base + polls * 1_100
      if (polls === 6) return { ...state.job, status: 'completed', result: {} }
      return state.job
    }
    const result = await dispatch(options(async () => { checks.count++; return true }))
    assert.deepEqual(result, {})
    assert.equal(created.length, 1)
    assert.equal((created[0]?.expiresAt as Date).getTime(), base + 150_000)
    assert.equal(updates.filter(({ data }) => 'expiresAt' in data).length, 0)
    assert.ok(checks.count >= 6)
    assert.ok(routingCalls() >= 6)
  })
})

test('producer renews only inside the expiry window and keeps longer-lived jobs alive', async () => {
  await fixture(async ({ state, updates, checks }) => {
    const base = state.now
    state.job = { status: 'leased', leaseExpiresAt: new Date(base + 120_000), result: null, expiresAt: new Date(base + 150_000) }
    let polls = 0
    state.poll = () => {
      polls++
      if (polls === 1) state.now = base + 95_000
      if (polls === 2) state.now = base + 200_000
      if (polls === 3) return { ...state.job, status: 'completed', result: { ok: true } }
      return state.job
    }
    const result = await dispatch(options(async () => { checks.count++; return true }))
    assert.deepEqual(result, { ok: true })
    const renewals = updates.filter(({ data }) => 'expiresAt' in data)
    assert.equal(renewals.length, 2)
    assert.equal((renewals[0]?.data.expiresAt as Date).getTime(), base + 95_000 + 150_000)
    assert.equal((renewals[1]?.data.expiresAt as Date).getTime(), base + 200_000 + 150_000)
    for (const [index, renewal] of renewals.entries()) {
      const now = index === 0 ? base + 95_000 : base + 200_000
      assert.deepEqual((renewal.where.expiresAt as { gt: Date; lte: Date }).gt, new Date(now))
      assert.deepEqual((renewal.where.expiresAt as { gt: Date; lte: Date }).lte, new Date(now + 60_000))
      assert.deepEqual(renewal.where.status, { in: ['queued', 'leased'] })
    }
  })
})

test('producer never renews an expired row and cancellation still closes the job', async () => {
  await fixture(async ({ state, updates, checks }) => {
    const base = state.now
    state.job = { status: 'queued', leaseExpiresAt: null, result: null, expiresAt: new Date(base + 30_000) }
    let polls = 0
    state.poll = () => {
      polls++
      if (polls === 1) {
        state.now = base + 40_000
        return state.job
      }
      state.job = { ...state.job, expiresAt: new Date(state.realNow() - 1_000) }
      return state.job
    }
    await assert.rejects(dispatch(options(async () => { checks.count++; return true })), /Processing cancelled/)
    assert.equal(updates.filter(({ data }) => 'expiresAt' in data).length, 0)
    assert.ok(updates.some(({ data }) => data.status === 'cancelled'))
  })
})

test('producer aborts waiting without renewing when the caller cancels', async () => {
  await fixture(async ({ state, updates, checks }) => {
    const base = state.now
    state.job = { status: 'leased', leaseExpiresAt: new Date(base + 120_000), result: null, expiresAt: new Date(base + 150_000) }
    const controller = new AbortController()
    state.poll = () => {
      controller.abort()
      return state.job
    }
    await assert.rejects(dispatch({ ...options(async () => { checks.count++; return true }), signal: controller.signal }))
    assert.equal(updates.filter(({ data }) => 'expiresAt' in data).length, 0)
    assert.ok(updates.some(({ data }) => data.status === 'cancelled'))
  })
})
