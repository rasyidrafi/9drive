import type { ProcessingResources } from '../src/modules/workers/host-resources.js'
import { imageFormats, renditionVideoFormats } from '../src/modules/media/profile.js'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  ProcessingWorkerError,
  type ProcessingCapabilities,
  type ProcessingHeartbeatOptions,
  type ProcessingJob,
} from '../src/modules/processing-worker/protocol.js'
import {
  processProcessingJob,
  runProcessingWorker,
  type ProcessingWorkerClientLike,
} from '../src/modules/processing-worker/runner.js'

function job(id: string, task: ProcessingJob['task'] = 'image.rendition'): ProcessingJob {
  return {
    id,
    task,
    leaseToken: `lease-${id}`,
    params: { id },
    inputBytes: '4',
  }
}

test('range preview passes a lease-bound reader without downloading the input', async t => {
  const workRoot = await temporary(t)
  const { calls, client } = stubClient({
    readRange: async (_job, request) => {
      assert.equal(request.total, 10)
      assert.equal(request.signal.aborted, false)
      return Buffer.from('abc')
    },
  })
  await processProcessingJob(client, {
    job: { ...job('range', 'ai.preview'), params: { inputMode: 'range', sizeBytes: 10 } },
    signal: new AbortController().signal,
    options: {
      workRoot,
      acquireSlot: async () => async () => {},
      engines: { 'ai.preview': async ({ rangeInput, signal }) => {
        assert.ok(rangeInput)
        assert.equal(rangeInput.size, 10)
        assert.equal((await rangeInput.read({ start: 0, end: 2, total: 10, signal })).toString(), 'abc')
        return {}
      } },
    },
  })
  assert.deepEqual(calls.downloads, [])
  assert.equal(calls.completed.length, 1)
  assert.deepEqual(calls.failed, [])
})

async function temporary(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), '9drive-processing-runner-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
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
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error('promise failed'))
      },
    )
  })
}

async function eventually(predicate: () => boolean, timeout = 2_000): Promise<void> {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(5)
  }
  throw new Error('timed out')
}

type HeartbeatRecord = {
  tasks: string[]
  concurrency?: number
  resources?: ProcessingResources
  capabilities?: ProcessingCapabilities
}

function heartbeatRecord(
  tasks: readonly ProcessingJob['task'][],
  request: AbortSignal | ProcessingHeartbeatOptions,
): HeartbeatRecord {
  if (!('signal' in request)) return { tasks: [...tasks] }
  return {
    tasks: [...tasks],
    ...(request.concurrency === undefined ? {} : { concurrency: request.concurrency }),
    ...(request.resources === undefined ? {} : { resources: request.resources }),
    ...(request.capabilities === undefined ? {} : { capabilities: request.capabilities }),
  }
}

type Calls = {
  heartbeats: HeartbeatRecord[]
  renewed: string[]
  completed: Array<{ id: string; result: Record<string, unknown> }>
  failed: string[]
  uploaded: Array<{ id: string; name: string; bytes: Buffer }>
  downloads: string[]
}

function stubClient(overrides: Partial<ProcessingWorkerClientLike> = {}) {
  const calls: Calls = {
    heartbeats: [],
    renewed: [],
    completed: [],
    failed: [],
    uploaded: [],
    downloads: [],
  }
  const client: ProcessingWorkerClientLike = {
    heartbeat: async (tasks, request) => {
      calls.heartbeats.push(heartbeatRecord(tasks, request))
    },
    claim: async () => null,
    renew: async (item) => {
      calls.renewed.push(item.id)
    },
    downloadInput: async ({ job: item, destination }) => {
      calls.downloads.push(item.id)
      await writeFile(destination, Buffer.from(item.id))
    },
    uploadOutput: async ({ job: item, name, filePath }) => {
      calls.uploaded.push({ id: item.id, name, bytes: await readFile(filePath) })
    },
    complete: async (item, options) => {
      calls.completed.push({ id: item.id, result: options.result })
    },
    fail: async (item) => {
      calls.failed.push(item.id)
    },
    ...overrides,
  }
  return { calls, client }
}

test('processing runner reports truthful capabilities/resources, uses host slots and uploads flat outputs', async t => {
  const workRoot = await temporary(t)
  const queue = [{ ...job('job-1', 'image.rendition'), priority: 3 }, null] as Array<ProcessingJob | null>
  const acquired: string[] = []
  const released: string[] = []
  const { calls, client } = stubClient({
    claim: async () => {
      const next = queue.shift()
      return next === undefined ? null : next
    },
  })
  const controller = new AbortController()
  const worker = runProcessingWorker(client, {
    signal: controller.signal,
    tasks: ['image.rendition', 'video.frame'],
    concurrency: 2,
    workRoot,
    heartbeatMs: 5,
    idlePollMs: 5,
    errorPollMs: 5,
    renewIntervalMs: 1_000,
    resources: async ({ activeJobs }) => ({ cpuPercent: 5, activeJobs, hostId: 'host-test', memoryBytes: 1024, memoryLimitBytes: 4096 }),
    acquireSlot: async ({ task, signal, priority }) => {
      assert.equal(signal.aborted, false)
      assert.equal(priority, 3)
      acquired.push(task)
      return async () => {
        released.push(task)
      }
    },
    engines: {
      'image.rendition': {
        execute: async ({ task, input, outputDir, params, signal }) => {
          assert.equal(task, 'image.rendition')
          assert.equal(await readFile(input, 'utf8'), 'job-1')
          assert.equal(params.id, 'job-1')
          assert.equal(signal.aborted, false)
          await writeFile(join(outputDir, 'b.webp'), Buffer.from('second'))
          await writeFile(join(outputDir, 'a.webp'), Buffer.from('first'))
          return { state: 'ready', image: 'a.webp', poster: 'b.webp' }
        },
      },
      'video.frame': {
        execute: async () => ({ frames: [] }),
      },
    },
  })
  try {
    await within(eventually(() => calls.completed.some(item => item.id === 'job-1')))
    await within(eventually(() => calls.heartbeats.some(item => item.resources?.activeJobs === 0)))
  } finally {
    controller.abort()
    await within(worker, 1_000)
  }
  assert.deepEqual(acquired, ['image.rendition'])
  assert.deepEqual(released, ['image.rendition'])
  assert.deepEqual(calls.downloads, ['job-1'])
  assert.deepEqual(
    calls.uploaded.map(item => [item.id, item.name, item.bytes.toString()]),
    [
      ['job-1', 'a.webp', 'first'],
      ['job-1', 'b.webp', 'second'],
    ],
  )
  assert.deepEqual(calls.completed, [
    { id: 'job-1', result: { state: 'ready', image: 'a.webp', poster: 'b.webp' } },
  ])
  assert.deepEqual(calls.failed, [])
  const heartbeat = calls.heartbeats[0]
  assert.ok(heartbeat !== undefined)
  assert.deepEqual(heartbeat.tasks, ['image.rendition', 'video.frame'])
  assert.equal(heartbeat.concurrency, 2)
  assert.equal(heartbeat.resources?.cpuPercent, 5)
  assert.equal(heartbeat.resources?.hostId, 'host-test')
  assert.equal(typeof heartbeat.resources?.memoryBytes, 'number')
  assert.ok((heartbeat.resources?.memoryLimitBytes ?? 0) > 0)
  assert.ok((heartbeat.resources?.memoryBytes ?? -1) >= 0)
  const videoLimit = (heartbeat.capabilities as { tasks: { maxInputBytes: string }[] }).tasks[1].maxInputBytes
  assert.ok(BigInt(videoLimit) > 0n && BigInt(videoLimit) <= 10737418240n)
  assert.deepEqual(heartbeat.capabilities, {
    tasks: [
      { task: 'image.rendition', concurrency: 2, maxInputBytes: '67108864', inputFormats: imageFormats, outputFormats: ['webp'] },
      { task: 'video.frame', concurrency: 2, maxInputBytes: videoLimit, inputFormats: [...renditionVideoFormats, 'image/gif', 'image/webp'], outputFormats: ['webp'] },
    ],
  })
  assert.deepEqual(await readdir(workRoot), [])
})

test('processing runner runs concurrent jobs with independent leases and aborts only the lost job', async t => {
  const workRoot = await temporary(t)
  const queue: Array<ProcessingJob | null> = [job('job-a'), job('job-b')]
  const startedA = Promise.withResolvers<void>()
  const startedB = Promise.withResolvers<void>()
  const abortedA = Promise.withResolvers<void>()
  let leaseLostChecked = false
  let siblingAborted: boolean | undefined
  let maxActive = 0
  let active = 0
  const renewedIds: string[] = []
  const { calls, client } = stubClient({
    claim: async () => queue.shift() ?? null,
    renew: async (item) => {
      renewedIds.push(item.id)
      if (item.id !== 'job-a' || leaseLostChecked) return
      leaseLostChecked = true
      await Promise.all([startedA.promise, startedB.promise])
      throw new ProcessingWorkerError('LEASE_LOST')
    },
  })
  const engine = {
    execute: async ({
      input,
      outputDir,
      signal,
    }: {
      input: string
      outputDir: string
      signal: AbortSignal
    }) => {
      const id = await readFile(input, 'utf8')
      active++
      maxActive = Math.max(maxActive, active)
      try {
        if (id === 'job-a') {
          startedA.resolve()
          await new Promise<void>(resolve => {
            if (signal.aborted) resolve()
            else signal.addEventListener('abort', () => resolve(), { once: true })
          })
          abortedA.resolve()
          throw new Error('aborted after lease loss')
        }
        startedB.resolve()
        await startedA.promise
        await abortedA.promise
        await sleep(20)
        siblingAborted = signal.aborted
        await writeFile(join(outputDir, 'image.webp'), Buffer.from('result'))
        return { state: 'ready', image: 'image.webp' }
      } finally {
        active--
      }
    },
  }
  const controller = new AbortController()
  const worker = runProcessingWorker(client, {
    signal: controller.signal,
    workRoot,
    tasks: ['image.rendition'],
    concurrency: 2,
    heartbeatMs: 10,
    idlePollMs: 5,
    errorPollMs: 5,
    renewIntervalMs: 2,
    acquireSlot: async () => async () => undefined,
    engines: { 'image.rendition': engine },
  })
  try {
    await within(eventually(() => calls.completed.some(item => item.id === 'job-b')))
  } finally {
    controller.abort()
    await within(worker, 1_000)
  }
  assert.equal(maxActive, 2)
  assert.equal(siblingAborted, false)
  assert.ok(renewedIds.includes('job-a'))
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(calls.completed.map(item => item.id), ['job-b'])
  assert.deepEqual(calls.uploaded.map(item => item.name), ['image.webp'])
  assert.deepEqual(await readdir(workRoot), [])
})

test('processing runner shutdown aborts work, skips fail reports and removes scratch files', async t => {
  const workRoot = await temporary(t)
  const queue: Array<ProcessingJob | null> = [job('job-a'), job('job-b')]
  const bothStarted = Promise.withResolvers<void>()
  let started = 0
  let aborted = 0
  const { calls, client } = stubClient({ claim: async () => queue.shift() ?? null })
  const engine = {
    execute: async ({ outputDir, signal }: { outputDir: string; signal: AbortSignal }) => {
      started++
      if (started === 2) bothStarted.resolve()
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve()
        else signal.addEventListener('abort', () => resolve(), { once: true })
      })
      if (signal.aborted) aborted++
      await writeFile(join(outputDir, 'image.webp'), Buffer.from('result'))
      return { state: 'ready', image: 'image.webp' }
    },
  }
  const controller = new AbortController()
  const worker = runProcessingWorker(client, {
    signal: controller.signal,
    workRoot,
    tasks: ['image.rendition'],
    concurrency: 2,
    heartbeatMs: 10,
    idlePollMs: 5,
    errorPollMs: 5,
    renewIntervalMs: 1_000,
    acquireSlot: async () => async () => undefined,
    engines: { 'image.rendition': engine },
  })
  await within(bothStarted.promise)
  controller.abort()
  await within(worker, 1_000)
  assert.equal(started, 2)
  assert.equal(aborted, 2)
  assert.deepEqual(calls.completed, [])
  assert.deepEqual(calls.failed, [])
  assert.deepEqual(await readdir(workRoot), [])
})

test('processing runner fails engine errors once and rejects invalid runner settings', async t => {
  const workRoot = await temporary(t)
  const queue: Array<ProcessingJob | null> = [job('job-fail')]
  const { calls, client } = stubClient({ claim: async () => queue.shift() ?? null })
  const controller = new AbortController()
  const worker = runProcessingWorker(client, {
    signal: controller.signal,
    workRoot,
    tasks: ['image.rendition'],
    concurrency: 1,
    heartbeatMs: 10,
    idlePollMs: 5,
    errorPollMs: 5,
    renewIntervalMs: 1_000,
    acquireSlot: async () => async () => undefined,
    engines: {
      'image.rendition': {
        execute: async () => {
          throw new Error('engine failed')
        },
      },
    },
  })
  try {
    await within(eventually(() => calls.failed.includes('job-fail')))
  } finally {
    controller.abort()
    await within(worker, 1_000)
  }
  assert.deepEqual(calls.failed, ['job-fail'])
  assert.deepEqual(calls.completed, [])
  assert.deepEqual(await readdir(workRoot), [])

  const signal = new AbortController().signal
  await assert.rejects(
    runProcessingWorker(client, { signal, concurrency: 9 }),
    { code: 'INVALID_JOB' },
  )
  await assert.rejects(
    runProcessingWorker(client, { signal, tasks: [] }),
    { code: 'INVALID_JOB' },
  )
  await assert.rejects(
    runProcessingWorker(client, {
      signal,
      tasks: ['image.thumbnail' as unknown as ProcessingJob['task']],
    }),
    { code: 'INVALID_JOB' },
  )
})
