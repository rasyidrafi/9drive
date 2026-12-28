import { jest, onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { tokenHash } = require('../src/modules/workers/runtime.js') as typeof import('../src/modules/workers/runtime.js')
const { handoff, validationWhere } = require('../src/modules/compression/transfer.js') as typeof import('../src/modules/compression/transfer.js')
const { drainValidations } = require('../src/modules/compression/validation-queue.js') as typeof import('../src/modules/compression/validation-queue.js')

type Job = {
  id: string; userId: string; fileId: string; status: string; objectId: string | null
  workerId: string | null; leaseHash: string | null; leaseExpiresAt: Date | null
  validationLeaseHash: string | null; validationLeaseExpiresAt: Date | null
  validationAttempts: number; processingFinishedAt: Date | null; errorCode: string | null
  normalized: boolean; mode: string; attempt: number; outputEtag: string | null
  expiresAt: Date | null; completedAt: Date | null; availableAt: Date
  outputBytes?: bigint | null; sha256?: string | null; sourceEtag?: string | null; originalBytes?: bigint
  file: { status: string; deletedAt: Date | null; user: { status: string } }
}

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1', userId: 'owner', fileId: 'file-1', status: 'validating', objectId: 'object-1',
    workerId: 'worker-1', leaseHash: tokenHash('lease-1'), leaseExpiresAt: null,
    validationLeaseHash: null, validationLeaseExpiresAt: null, validationAttempts: 0,
    processingFinishedAt: new Date(1_000), errorCode: null, normalized: false, mode: 'review',
    attempt: 1, outputEtag: null, expiresAt: null, completedAt: null, availableAt: new Date(0),
    file: { status: 'active', deletedAt: null, user: { status: 'active' } }, ...overrides,
  }
}

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(where)) {
    if (key === 'file' || key === 'user') {
      if (!matches(row[key] as Record<string, unknown>, value as Record<string, unknown>)) return false
      continue
    }
    if (key === 'OR') {
      if (!(value as Record<string, unknown>[]).some(clause => matches(row, clause))) return false
      continue
    }
    if (typeof value === 'object' && value !== null) {
      if ('lte' in value) {
        const current = row[key]
        if (!(current instanceof Date && current <= (value as { lte: Date }).lte)) return false
        continue
      }
      if ('gt' in value) {
        const current = row[key]
        if (!(current instanceof Date && current > (value as { gt: Date }).gt)) return false
        continue
      }
      if ('in' in value) {
        if (!(value as { in: unknown[] }).in.includes(row[key])) return false
        continue
      }
    }
    if (row[key] !== value) return false
  }
  return true
}

function apply(row: Record<string, unknown>, data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'object' && value !== null && 'increment' in value) {
      row[key] = Number(row[key] ?? 0) + Number((value as { increment: number }).increment)
    } else row[key] = value
  }
}

function memoryDb() {
  const jobs = new Map<string, Job>()
  const objects = new Map<string, { id: string; jobId: string; objectId: string; state: string; session: string | null }>()
  const db = {
    compressionJob: {
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0
        for (const row of jobs.values()) {
          if (!matches(row, where)) continue
          apply(row, data)
          count++
        }
        return { count }
      },
      findUnique: async ({ where }: { where: { id: string } }) => structuredClone(jobs.get(where.id) ?? null),
    },
    compressionObject: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        const row = [...objects.values()].find(item => item.objectId === where.objectId && item.jobId === where.jobId)
        return row ? { ...row } : null
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0
        for (const row of objects.values()) {
          if (!matches(row, where)) continue
          apply(row, data)
          count++
        }
        return { count }
      },
    },
    $queryRaw: async (sql: TemplateStringsArray, ...params: unknown[]) => {
      assert.match(sql.join('?'), /FROM compression_jobs/)
      const now = params[0] as Date
      const row = [...jobs.values()].find(item => item.status === 'validating' &&
        (item.validationLeaseExpiresAt === null || item.validationLeaseExpiresAt <= now))
      return row ? [{ id: row.id }] : []
    },
  }
  return {
    db, jobs, objects,
    put(row: Job) { jobs.set(row.id, row); return row },
    putObject(row: { id: string; jobId: string; objectId: string; state: string; etag?: string; bytes?: bigint; session?: string | null }) {
      objects.set(row.id, { session: null, ...row }); return row
    },
  }
}

function install(fixture: ReturnType<typeof memoryDb>) {
  const originalTransaction = Reflect.get(prisma, '$transaction')
  Reflect.set(prisma, '$transaction', async (run: (tx: unknown) => unknown) => await run(fixture.db))
  onTestFinished(() => { Reflect.set(prisma, '$transaction', originalTransaction) })
  for (const [delegate, methods] of Object.entries(fixture.db)) {
    if (delegate === '$queryRaw') continue
    const target = (prisma as unknown as Record<string, Record<string, unknown>>)[delegate]
    if (!target) continue
    for (const [method, fn] of Object.entries(methods as Record<string, unknown>)) {
      const original = Reflect.get(target, method)
      Reflect.set(target, method, fn)
      onTestFinished(() => { Reflect.set(target, method, original) })
    }
  }
  return fixture
}

test('handoff parks the output durably and preserves the original worker proof', async () => {
  const fixture = install(memoryDb())
  const row = job({ status: 'leased', leaseExpiresAt: new Date(Date.now() + 60_000), normalized: false, mode: 'replace' })
  fixture.put(row)
  Object.assign(row.file, { userId: row.userId })
  fixture.putObject({ etag: 'output', bytes: 10n, id: 'obj-1', jobId: row.id, objectId: 'object-1', state: 'uploading',
    session: encryptText(JSON.stringify({ id: 'object-1', upload: 'u', offset: '10', parts: [] })) })
  row.outputBytes = 10n
  row.sha256 = 'a'.repeat(64)
  row.sourceEtag = 'etag'
  row.originalBytes = 100n

  await handoff(row as never, { normalized: true })

  assert.equal(row.status, 'review')
  assert.ok(row.processingFinishedAt instanceof Date)
  assert.equal(row.normalized, true)
  assert.equal(row.mode, 'replace')
  assert.equal(row.workerId, 'worker-1', 'the proof survives handoff')
  assert.equal(row.leaseHash, tokenHash('lease-1'))
  assert.equal(row.leaseExpiresAt, null, 'the compression lease is released')
})

test('validationWhere fences the trusted worker by lease hash and object', () => {
  const row = job()
  const fence = validationWhere(row as never, 'lease-1')
  const expires = (fence.validationLeaseExpiresAt as { gt: Date }).gt
  assert.deepEqual(fence, { id: row.id, status: 'validating', validationLeaseHash: tokenHash('lease-1'),
    validationLeaseExpiresAt: { gt: expires }, objectId: 'object-1' })
  assert.ok(expires.getTime() <= Date.now())
})

test('drain claims a parked job and stages review', async () => {
  const fixture = install(memoryDb())
  const row = fixture.put(job())
  fixture.putObject({ id: 'obj-1', jobId: row.id, objectId: 'object-1', state: 'uploading' })
  const seen: string[] = []
  await drainValidations({ signal: new AbortController().signal, validate: async (claimed, { lease }) => {
    seen.push(claimed.id)
    const changed = await prisma.compressionJob.updateMany({ where: validationWhere(claimed as never, lease),
      data: { status: 'review', validationLeaseHash: null, validationLeaseExpiresAt: null } })
    assert.equal(changed.count, 1)
  } })

  assert.deepEqual(seen, [row.id])
  assert.equal(row.status, 'review')
  assert.equal(row.validationLeaseHash, null)
})

test('a long decode renews its lease and cannot detach output after a takeover', async () => {
  jest.useFakeTimers({ now: 10_000 })
  onTestFinished(() => { jest.useRealTimers() })
  const fixture = install(memoryDb())
  const row = fixture.put(job({ validationAttempts: 2 }))
  fixture.putObject({ id: 'obj-1', jobId: row.id, objectId: 'object-1', state: 'uploading' })
  let renewed = false
  let aborted = false
  await drainValidations({ signal: new AbortController().signal, validate: async (_, { signal }) => {
    const first = row.validationLeaseExpiresAt!.getTime()
    jest.advanceTimersByTime(30_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    renewed = row.validationLeaseExpiresAt!.getTime() > first
    row.validationLeaseHash = tokenHash('new-owner')
    jest.advanceTimersByTime(30_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    aborted = signal.aborted
    throw new Error('interrupted')
  } })
  assert.ok(renewed && aborted)
  assert.equal(row.status, 'validating')
  assert.equal(row.validationLeaseHash, tokenHash('new-owner'))
  assert.equal(fixture.objects.get('obj-1')?.state, 'uploading')
})

test('a failed decode retries with backoff and only detaches the parked output at the cap', async () => {
  const fixture = install(memoryDb())
  const row = fixture.put(job({ validationAttempts: 1 }))
  fixture.putObject({ id: 'obj-1', jobId: row.id, objectId: 'object-1', state: 'uploading' })
  const validate = async () => { throw new Error('decode failed') }

  await drainValidations({ signal: new AbortController().signal, validate })
  assert.equal(row.status, 'validating', 'a transient failure keeps the job parked')
  assert.equal(row.errorCode, 'VALIDATION_FAILED')
  assert.ok(row.validationLeaseExpiresAt instanceof Date)
  assert.equal(fixture.objects.get('obj-1')!.state, 'uploading', 'parked output survives a retry')

  row.validationAttempts = 3
  row.validationLeaseExpiresAt = new Date(0)
  await drainValidations({ signal: new AbortController().signal, validate })
  assert.equal(row.status, 'failed')
  assert.equal(row.errorCode, 'VALIDATION_FAILED')
  assert.equal(fixture.objects.get('obj-1')!.state, 'discard', 'terminal failure releases the output')
})

test('a stale source cancels validation and releases the parked output', async () => {
  const fixture = install(memoryDb())
  const row = fixture.put(job({ file: { status: 'deleted', deletedAt: new Date(1), user: { status: 'active' } } }))
  fixture.putObject({ id: 'obj-1', jobId: row.id, objectId: 'object-1', state: 'uploading' })
  let called = false
  await drainValidations({ signal: new AbortController().signal, validate: async () => { called = true } })

  assert.equal(called, false)
  assert.equal(row.status, 'failed')
  assert.equal(row.errorCode, 'VALIDATION_CANCELLED')
  assert.equal(fixture.objects.get('obj-1')!.state, 'discard')
})

test('an expired validation lease is taken over by the next drain', async () => {
  const fixture = install(memoryDb())
  const row = fixture.put(job({ validationLeaseHash: tokenHash('stale'), validationLeaseExpiresAt: new Date(0) }))
  fixture.putObject({ id: 'obj-1', jobId: row.id, objectId: 'object-1', state: 'uploading' })
  const seen: string[] = []
  await drainValidations({ signal: new AbortController().signal, validate: async (claimed, { lease }) => {
    seen.push(claimed.id)
    await prisma.compressionJob.updateMany({ where: validationWhere(claimed as never, lease), data: { status: 'review' } })
  } })

  assert.deepEqual(seen, [row.id])
  assert.equal(row.status, 'review')
  assert.notEqual(row.validationLeaseHash, tokenHash('stale'))
})


test('every completion requires a committed upload and live lease, skips decoding and preserves the queued replacement decision', async () => {
  const fixture = install(memoryDb())
  const row = fixture.put(job({ status: 'leased', leaseExpiresAt: new Date(0), mode: 'replace', originalBytes: 100n,
    outputBytes: 10n, sha256: 'a'.repeat(64), sourceEtag: 'source', processingFinishedAt: null }))
  Object.assign(row.file, { userId: row.userId })
  const obj = { id: 'obj', jobId: row.id, objectId: 'object-1', state: 'uploading', bytes: 10n,
    session: encryptText(JSON.stringify({ id: 'object-1', upload: 'u', offset: '10', parts: [] })) }
  fixture.putObject(obj)
  const finish = () => handoff(row as never, { normalized: false })
  await assert.rejects(finish())
  fixture.putObject({ ...obj, etag: 'committed' })
  await assert.rejects(finish())
  row.leaseExpiresAt = new Date(Date.now() + 60_000)
  await finish()
  assert.equal(row.status, 'review')
  assert.equal(row.mode, 'replace')
  assert.equal(row.validationAttempts, 0)
  assert.equal(row.leaseExpiresAt, null)
  assert.equal(row.outputEtag, 'committed')
  assert.ok(row.processingFinishedAt instanceof Date)
  assert.equal(fixture.objects.get('obj')?.state, 'staged')
  assert.equal(fixture.objects.get('obj')?.session, null)
})
