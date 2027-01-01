import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import sharp from 'sharp'
import type { CompressionJob } from '../src/modules/compressor/client.js'
import {
  processCompressionJob,
  type CompressionEngine,
  type CompressionWorkerClientLike,
} from '../src/modules/compressor/runner.js'
import { acquireHostSlot } from '../src/modules/workers/host-budget.js'

const BUDGET_ENV_KEYS = [
  'WORKER_BUDGET_DIR',
  'WORKER_BUDGET_CPU',
  'WORKER_BUDGET_RAM_MB',
  'WORKER_BUDGET_GPU_MEMORY_MB',
  'WORKER_BUDGET_HEAVY_JOBS',
  'WORKER_BUDGET_STALE_MS',
  'WORKER_BUDGET_POLL_MS',
  'WORKER_BUDGET_TASKS',
] as const

type BudgetEnvKey = (typeof BUDGET_ENV_KEYS)[number]
type BudgetEnv = Partial<Record<BudgetEnvKey, string>>

function saveBudgetEnv(): void {
  const previous = new Map<string, string | undefined>()
  for (const key of BUDGET_ENV_KEYS) previous.set(key, process.env[key])
  onTestFinished(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

function applyBudgetEnv(values: BudgetEnv): void {
  for (const key of BUDGET_ENV_KEYS) {
    const value = values[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

async function temporary(prefix = '9drive-host-budget-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function budgetDirectory(settings: BudgetEnv): Promise<string> {
  const dir = await temporary()
  saveBudgetEnv()
  applyBudgetEnv({
    WORKER_BUDGET_DIR: dir,
    WORKER_BUDGET_POLL_MS: '5',
    ...settings,
  })
  return dir
}

function within<T>(promise: Promise<T>, timeout = 2_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), timeout)
    promise.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

test('missing budget settings is a no-op and does not create files', async () => {
  saveBudgetEnv()
  const base = await temporary()
  const missing = join(base, 'nested')
  applyBudgetEnv({ WORKER_BUDGET_DIR: missing })
  const signal = new AbortController().signal
  const release = await acquireHostSlot({ task: 'video.compress', signal })
  await release()
  await release()
  await assert.rejects(stat(missing), { code: 'ENOENT' })

  applyBudgetEnv({ WORKER_BUDGET_CPU: 'invalid' })
  const preAborted = new AbortController()
  preAborted.abort()
  const noopRelease = await acquireHostSlot({ task: 'image.compress', signal: preAborted.signal })
  await noopRelease()
  await assert.rejects(stat(missing), { code: 'ENOENT' })
})

test('budget settings reject invalid or unbounded values', async () => {
  const dir = await temporary()
  saveBudgetEnv()
  const invalid: BudgetEnv[] = [
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '0' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1025' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1.2345' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: 'many' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_RAM_MB: '0' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_RAM_MB: '1048577' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_RAM_MB: '1.5' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_GPU_MEMORY_MB: '0' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_GPU_MEMORY_MB: '-1' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_HEAVY_JOBS: '0' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_HEAVY_JOBS: '1025' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1', WORKER_BUDGET_STALE_MS: '49' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1', WORKER_BUDGET_STALE_MS: '3600001' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1', WORKER_BUDGET_POLL_MS: '0' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1', WORKER_BUDGET_POLL_MS: '10001' },
    { WORKER_BUDGET_DIR: dir, WORKER_BUDGET_CPU: '1', WORKER_BUDGET_TASKS: 'not-json' },
    {
      WORKER_BUDGET_DIR: dir,
      WORKER_BUDGET_CPU: '1',
      WORKER_BUDGET_TASKS: '{"custom.job":{"cpu":1,"ramMb":10,"gpuMb":0}}',
    },
  ]
  for (const settings of invalid) {
    applyBudgetEnv(settings)
    await assert.rejects(
      acquireHostSlot({ task: 'image.compress', signal: new AbortController().signal }),
      /WORKER_BUDGET/,
    )
  }
})

test('a task larger than a configured limit fails instead of waiting forever', async () => {
  await budgetDirectory({ WORKER_BUDGET_CPU: '1' })
  await assert.rejects(
    acquireHostSlot({ task: 'video.compress', signal: new AbortController().signal }),
    /cannot satisfy/,
  )
})

test('reservations enforce shared limits and release wakes waiters', async () => {
  const dir = await budgetDirectory({
    WORKER_BUDGET_CPU: '2',
    WORKER_BUDGET_RAM_MB: '2048',
    WORKER_BUDGET_GPU_MEMORY_MB: '1024',
    WORKER_BUDGET_HEAVY_JOBS: '1',
  })
  const signal = new AbortController().signal
  const first = await acquireHostSlot({ task: 'video.compress', signal })
  const second = acquireHostSlot({ task: 'video.compress', signal })
  const state = await Promise.race([
    second.then(() => 'acquired'),
    sleep(40).then(() => 'waiting'),
  ])
  assert.equal(state, 'waiting')
  await first()
  const releaseSecond = await within(second)
  await releaseSecond()
  assert.deepEqual(await readdir(dir), [])
})

test('concurrent reservations never exceed shared capacity', async () => {
  const dir = await budgetDirectory({
    WORKER_BUDGET_CPU: '2',
    WORKER_BUDGET_RAM_MB: '1024',
    WORKER_BUDGET_HEAVY_JOBS: '10',
  })
  let active = 0
  let maxActive = 0
  let acquired = 0
  const runs = Array.from({ length: 6 }, async () => {
    const release = await acquireHostSlot({
      task: 'image.compress',
      signal: new AbortController().signal,
    })
    active++
    acquired++
    maxActive = Math.max(maxActive, active)
    try {
      await sleep(80)
    } finally {
      active--
      await release()
    }
  })
  await within(Promise.all(runs), 3_000)
  assert.equal(acquired, 6)
  assert.equal(maxActive, 2)
  assert.deepEqual(await readdir(dir), [])
})

test('waiting acquisition aborts promptly without leaking a reservation', async () => {
  const dir = await budgetDirectory({
    WORKER_BUDGET_CPU: '2',
    WORKER_BUDGET_RAM_MB: '2048',
    WORKER_BUDGET_GPU_MEMORY_MB: '1024',
    WORKER_BUDGET_HEAVY_JOBS: '1',
  })
  const signal = new AbortController().signal
  const first = await acquireHostSlot({ task: 'video.compress', signal })
  const controller = new AbortController()
  const waiting = acquireHostSlot({ task: 'video.compress', signal: controller.signal })
  await sleep(30)
  controller.abort()
  await assert.rejects(within(waiting, 500), { name: 'AbortError' })
  const entries = await readdir(dir)
  assert.equal(entries.filter(name => name.startsWith('.slot-')).length, 1)

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(
    acquireHostSlot({ task: 'image.compress', signal: preAborted.signal }),
    { name: 'AbortError' },
  )
  await first()
  assert.deepEqual(await readdir(dir), [])
  const next = await acquireHostSlot({ task: 'image.compress', signal })
  await next()
})

test('stale reservations and abandoned temporary files are cleaned up', async () => {
  const dir = await budgetDirectory({
    WORKER_BUDGET_CPU: '2',
    WORKER_BUDGET_RAM_MB: '2048',
    WORKER_BUDGET_GPU_MEMORY_MB: '1024',
    WORKER_BUDGET_HEAVY_JOBS: '1',
    WORKER_BUDGET_STALE_MS: '500',
  })
  const staleTime = new Date(Date.now() - 5_000)
  const staleSlot = join(dir, '.slot-stale.json')
  await writeFile(staleSlot, JSON.stringify({
    version: 1,
    id: 'stale',
    task: 'video.compress',
    resources: { cpuMillis: 2000, ramMb: 2048, gpuMemoryMb: 1024, heavy: true },
    createdAt: 1,
    updatedAt: 1,
    expiresAt: Date.now() - 1_000,
    pid: 999,
  }))
  await utimes(staleSlot, staleTime, staleTime)
  const corruptSlot = join(dir, '.slot-corrupt.json')
  await writeFile(corruptSlot, 'not json')
  const abandonedTemp = join(dir, '.tmp-abandoned')
  await writeFile(abandonedTemp, 'partial')
  await utimes(abandonedTemp, staleTime, staleTime)

  const release = await acquireHostSlot({
    task: 'video.compress',
    signal: new AbortController().signal,
  })
  const names = await readdir(dir)
  assert.ok(!names.includes('.slot-stale.json'))
  assert.ok(!names.includes('.slot-corrupt.json'))
  assert.ok(!names.includes('.tmp-abandoned'))
  assert.equal(names.filter(name => name.startsWith('.slot-')).length, 1)
  await release()
  assert.deepEqual(await readdir(dir), [])
})

test('heartbeat keeps an active reservation fresh beyond the stale timeout', async () => {
  const dir = await budgetDirectory({
    WORKER_BUDGET_CPU: '2',
    WORKER_BUDGET_RAM_MB: '2048',
    WORKER_BUDGET_GPU_MEMORY_MB: '1024',
    WORKER_BUDGET_HEAVY_JOBS: '1',
    WORKER_BUDGET_STALE_MS: '1000',
  })
  const signal = new AbortController().signal
  const first = await acquireHostSlot({ task: 'video.compress', signal })
  // Exercise multiple refreshes without treating a brief CI scheduling pause as a dead worker.
  await sleep(2_100)
  const second = acquireHostSlot({ task: 'video.compress', signal })
  const state = await Promise.race([
    second.then(() => 'acquired'),
    sleep(60).then(() => 'waiting'),
  ])
  assert.equal(state, 'waiting')
  await first()
  const releaseSecond = await within(second)
  await releaseSecond()
  assert.deepEqual(await readdir(dir), [])
})

test('explicit task costs override built-in estimates', async () => {
  const dir = await budgetDirectory({
    WORKER_BUDGET_CPU: '4',
    WORKER_BUDGET_RAM_MB: '4096',
    WORKER_BUDGET_HEAVY_JOBS: '1',
    WORKER_BUDGET_TASKS: JSON.stringify({
      'custom.job': { cpu: 1, ramMb: 512, gpuMb: 0, heavy: false },
    }),
  })
  const signal = new AbortController().signal
  const custom = await acquireHostSlot({ task: 'custom.job', signal })
  const image = await within(acquireHostSlot({ task: 'image.compress', signal }))
  const waiting = acquireHostSlot({ task: 'image.compress', signal })
  const state = await Promise.race([
    waiting.then(() => 'acquired'),
    sleep(40).then(() => 'waiting'),
  ])
  assert.equal(state, 'waiting')
  await custom()
  await image()
  const releaseWaiting = await within(waiting)
  await releaseWaiting()
  assert.deepEqual(await readdir(dir), [])
})

// WHY: Strip pHYs (density) like compressor-client-runner.test.ts: a raw sharp PNG carries density,
// WHY: and validate() then demands an equivalent EXIF density on the WebP output, failing the job.
const compressionFixturePng = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#b06432' } }).png({ compressionLevel: 0 }).toBuffer()
const compressionFixtureSource = (() => {
  const chunks = [compressionFixturePng.subarray(0, 8)]
  for (let pos = 8; pos < compressionFixturePng.length;) {
    const end = pos + 12 + compressionFixturePng.readUInt32BE(pos)
    if (compressionFixturePng.toString('ascii', pos + 4, pos + 8) !== 'pHYs') chunks.push(compressionFixturePng.subarray(pos, end))
    pos = end
  }
  return Buffer.concat(chunks)
})()
const compressionFixtureJob = (id: string): CompressionJob => ({
  id,
  task: 'image.compress',
  mimeType: 'image/png',
  sizeBytes: String(compressionFixtureSource.length),
  leaseToken: `lease-${id}`,
})

test('compressor runner holds the host slot and renews the lease while waiting', async () => {
  const budgetDir = await budgetDirectory({
    WORKER_BUDGET_CPU: '1',
    WORKER_BUDGET_RAM_MB: '512',
    WORKER_BUDGET_HEAVY_JOBS: '1',
    WORKER_BUDGET_STALE_MS: '5000',
  })
  const workRoot = await temporary('9drive-runner-budget-test-')
  const startedA = Promise.withResolvers<void>()
  const finishA = Promise.withResolvers<void>()
  let startedB = false
  let engineCalls = 0
  const engine: CompressionEngine = async (input, { output }) => {
    engineCalls++
    if (engineCalls === 1) {
      startedA.resolve()
      await finishA.promise
    } else {
      startedB = true
    }
    const source = await readFile(input)
    // WHY: Another test file in this process may load the media renderer, whose sharp allowlist blocks path-based loaders.
    const webp = await sharp(source).webp({ lossless: true }).toBuffer()
    await writeFile(output, webp)
    return 'encoded'
  }
  const calls = { renewed: [] as string[], failed: [] as string[], completed: [] as string[] }
  const client: CompressionWorkerClientLike = {
    heartbeat: async () => undefined,
    claim: async () => null,
    renew: async job => {
      calls.renewed.push(job.id)
    },
    downloadInput: async ({ destination }) => {
      await writeFile(destination, compressionFixtureSource)
    },
    skip: async () => undefined,
    fail: async ({ job }) => {
      calls.failed.push(job.id)
    },
    openOutput: async () => ({ offset: 0, chunkSize: 1024 }),
    putOutput: async () => 0,
    uploadOutput: async () => undefined,
    complete: async job => {
      calls.completed.push(job.id)
    },
  }
  const processingA = processCompressionJob(client, {
    job: compressionFixtureJob('job-a'),
    signal: new AbortController().signal,
    options: { workRoot, engines: { image: engine }, renewIntervalMs: 5 },
  })
  await within(startedA.promise)
  const processingB = processCompressionJob(client, {
    job: compressionFixtureJob('job-b'),
    signal: new AbortController().signal,
    options: { workRoot, engines: { image: engine }, renewIntervalMs: 5 },
  })
  try {
    let renewedWhileWaiting = false
    for (let attempt = 0; attempt < 100 && !renewedWhileWaiting; attempt++) {
      await sleep(5)
      renewedWhileWaiting = calls.renewed.includes('job-b') && !startedB
    }
    assert.equal(renewedWhileWaiting, true)
  } finally {
    finishA.resolve()
    await within(Promise.all([processingA, processingB]))
  }
  assert.equal(startedB, true)
  assert.deepEqual([...calls.completed].sort(), ['job-a', 'job-b'])
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(await readdir(workRoot), [])
  assert.deepEqual(await readdir(budgetDir), [])
})


test('higher-priority waiter is admitted before an earlier low-priority waiter', async () => {
  const dir = await budgetDirectory({ WORKER_BUDGET_CPU: '1', WORKER_BUDGET_STALE_MS: '1000' })
  async function waitForQueueSize(size: number) {
    const deadline = Date.now() + 2_000
    while ((await readdir(dir)).filter(name => name.startsWith('.wait-') && name.endsWith('.json')).length !== size) {
      if (Date.now() >= deadline) assert.fail(`Expected ${size} queued reservations`)
      await sleep(5)
    }
  }
  const signal = new AbortController().signal
  const held = await acquireHostSlot({ task: 'image.thumbnail', signal })
  const low = acquireHostSlot({ task: 'image.thumbnail', signal, priority: 0 })
  await waitForQueueSize(1)
  const high = acquireHostSlot({ task: 'image.thumbnail', signal, priority: 4 })
  await waitForQueueSize(2)
  await held()
  const highRelease = await within(high)
  await highRelease()
  const lowRelease = await within(low)
  await lowRelease()
})
