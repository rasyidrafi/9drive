import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  BudgetExceeded, MAX_VIDEO_BYTES, MAX_VIDEO_RANGE_BYTES, MAX_VIDEO_REQUESTS, videoBudget,
} from '../src/modules/media-frames/budget.js'
import type { ReadRange } from '../src/modules/media-frames/types.js'

const freshSignal = () => new AbortController().signal

function makeSource(length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length)
  for (let i = 0; i < length; i++) buffer[i] = (i * 131 + (i >>> 8) * 17 + 7) & 0xff
  return buffer
}

function recordingReader(source: Buffer) {
  const calls: Array<[number, number]> = []
  const read: ReadRange = async ({ start, end, total, signal }) => {
    if (signal.aborted) throw signal.reason
    assert.equal(total, source.length)
    calls.push([start, end])
    return source.subarray(start, end + 1)
  }
  return { calls, read }
}

function assertNonOverlapping(calls: Array<[number, number]>) {
  const sorted = [...calls].sort((a, b) => a[0] - b[0])
  for (let i = 0; i < sorted.length; i++) {
    const [start, end] = sorted[i]
    assert.ok(start <= end)
    assert.ok(end - start + 1 <= MAX_VIDEO_RANGE_BYTES)
    if (i > 0) assert.ok(sorted[i - 1][1] < start, `ranges overlap: ${JSON.stringify(sorted)}`)
  }
}

test('serves sequential AVIO reads from bounded non-overlapping windows and exact slices', async () => {
  const total = 4 * 1024 * 1024
  const source = makeSource(total)
  const { calls, read } = recordingReader(source)
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()
  const step = 32 * 1024

  for (let offset = 0; offset < 2 * 512 * 1024; offset += step) {
    const bytes = await budgeted({ start: offset, end: offset + step - 1, total, signal })
    assert.equal(bytes.length, step)
    assert.deepEqual(bytes, source.subarray(offset, offset + step))
  }
  assert.deepEqual(calls, [
    [0, 512 * 1024 - 1],
    [512 * 1024, 1024 * 1024 - 1],
  ])

  const overlap = await budgeted({ start: 512 * 1024 - 1000, end: 512 * 1024 + 1000, total, signal })
  assert.equal(overlap.length, 2001)
  assert.deepEqual(overlap, source.subarray(512 * 1024 - 1000, 512 * 1024 + 1001))
  assert.equal(calls.length, 2)
  assertNonOverlapping(calls)
})

test('fetches only missing gaps for overlapping and out-of-order requests', async () => {
  const total = 2 * 1024 * 1024
  const source = makeSource(total)
  const { calls, read } = recordingReader(source)
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()

  const first = await budgeted({ start: 1000, end: 1100, total, signal })
  assert.deepEqual(first, source.subarray(1000, 1101))
  assert.deepEqual(calls, [[1000, 1000 + 512 * 1024 - 1]])

  const prefix = await budgeted({ start: 0, end: 2000, total, signal })
  assert.equal(prefix.length, 2001)
  assert.deepEqual(prefix, source.subarray(0, 2001))
  assert.deepEqual(calls, [
    [1000, 1000 + 512 * 1024 - 1],
    [0, 999],
  ])

  const combined = await budgeted({ start: 500, end: 1000 + 512 * 1024 - 1, total, signal })
  assert.equal(combined.length, 1000 + 512 * 1024 - 500)
  assert.deepEqual(combined, source.subarray(500, 1000 + 512 * 1024))
  assert.equal(calls.length, 2)
  assertNonOverlapping(calls)
})

test('reuses cached head and tail windows for the renderer fallback path', async () => {
  const total = 3 * 512 * 1024
  const source = makeSource(total)
  const { calls, read } = recordingReader(source)
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()
  const window = 512 * 1024

  const head = await budgeted({ start: 0, end: window - 1, total, signal })
  assert.deepEqual(head, source.subarray(0, window))
  assert.deepEqual(calls, [[0, window - 1]])

  const tailStart = total - window
  const tail = await budgeted({ start: tailStart, end: total - 1, total, signal })
  assert.deepEqual(tail, source.subarray(tailStart, total))
  assert.deepEqual(calls, [[0, window - 1], [tailStart, total - 1]])

  // Falling back to the already cached head causes no provider request.
  const headAgain = await budgeted({ start: 0, end: window - 1, total, signal })
  assert.deepEqual(headAgain, head)
  assert.equal(calls.length, 2)

  // A cross-window request fetches only the missing middle window.
  const middle = await budgeted({ start: window - 1024, end: tailStart + 1024, total, signal })
  assert.deepEqual(middle, source.subarray(window - 1024, tailStart + 1025))
  assert.deepEqual(calls[2], [window, tailStart - 1])
  assert.equal(calls.length, 3)
  assertNonOverlapping(calls)
})

test('validates ranges and totals before dispatch and enforces exact returned lengths', async () => {
  assert.throws(() => videoBudget({ total: 0, read: async () => Buffer.alloc(0) }), RangeError)
  assert.throws(() => videoBudget({ total: -1, read: async () => Buffer.alloc(0) }), RangeError)
  assert.throws(() => videoBudget({ total: 1.5, read: async () => Buffer.alloc(0) }), RangeError)
  assert.throws(() => videoBudget({ total: Number.MAX_SAFE_INTEGER + 1, read: async () => Buffer.alloc(0) }), RangeError)

  const total = 2 * 1024 * 1024
  let calls = 0
  const read: ReadRange = async ({ start, end }) => {
    calls++
    return Buffer.alloc(end - start + 1)
  }
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()

  await assert.rejects(budgeted({ start: 0, end: 9, total: total + 1, signal }), RangeError)
  await assert.rejects(budgeted({ start: -1, end: 0, total, signal }), RangeError)
  await assert.rejects(budgeted({ start: 5, end: 4, total, signal }), RangeError)
  await assert.rejects(budgeted({ start: 0, end: total, total, signal }), RangeError)
  await assert.rejects(budgeted({ start: 0.5, end: 10, total, signal }), RangeError)
  await assert.rejects(budgeted({ start: 0, end: MAX_VIDEO_RANGE_BYTES, total, signal }), BudgetExceeded)
  assert.equal(calls, 0)

  let attempts = 0
  const flakyBudget = videoBudget({ total: 4096, read: async ({ start, end }) => {
    attempts++
    const length = end - start + 1
    return Buffer.alloc(attempts === 1 ? length - 1 : length, 42)
  } })
  await assert.rejects(flakyBudget({ start: 100, end: 199, total: 4096, signal: freshSignal() }), /RANGE_LENGTH_MISMATCH/)
  const retry = await flakyBudget({ start: 100, end: 199, total: 4096, signal: freshSignal() })
  assert.equal(retry.length, 100)
  assert.ok(retry.every(byte => byte === 42))
  assert.equal(attempts, 2)

  const failure = new Error('provider down')
  await assert.rejects(
    videoBudget({ total: 4096, read: async () => { throw failure } })({ start: 0, end: 99, total: 4096, signal: freshSignal() }),
    error => error === failure,
  )
})

test('enforces the byte cap, including failed reads, while cached reads stay free', async () => {
  const total = 10 * 1024 * 1024
  const source = makeSource(total)
  const { calls, read } = recordingReader(source)
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()

  for (let i = 0; i < MAX_VIDEO_BYTES / MAX_VIDEO_RANGE_BYTES; i++) {
    const start = i * MAX_VIDEO_RANGE_BYTES
    const bytes = await budgeted({ start, end: start + MAX_VIDEO_RANGE_BYTES - 1, total, signal })
    assert.equal(bytes.length, MAX_VIDEO_RANGE_BYTES)
    assert.deepEqual(bytes, source.subarray(start, start + MAX_VIDEO_RANGE_BYTES))
  }
  assert.equal(calls.length, MAX_VIDEO_BYTES / MAX_VIDEO_RANGE_BYTES)
  assert.equal(calls.reduce((sum, [start, end]) => sum + end - start + 1, 0), MAX_VIDEO_BYTES)

  const before = calls.length
  await assert.rejects(
    budgeted({ start: MAX_VIDEO_BYTES, end: MAX_VIDEO_BYTES + 10, total, signal }),
    BudgetExceeded,
  )
  assert.equal(calls.length, before)

  const cached = await budgeted({ start: 0, end: 1023, total, signal })
  assert.deepEqual(cached, source.subarray(0, 1024))
  assert.equal(calls.length, before)

  let failedCalls = 0
  const failingBudget = videoBudget({ total: MAX_VIDEO_BYTES, read: async () => {
    failedCalls++
    throw new Error('failed read')
  } })
  for (let i = 0; i < MAX_VIDEO_BYTES / MAX_VIDEO_RANGE_BYTES; i++) {
    const start = i * MAX_VIDEO_RANGE_BYTES
    await assert.rejects(
      failingBudget({ start, end: start + MAX_VIDEO_RANGE_BYTES - 1, total: MAX_VIDEO_BYTES, signal: freshSignal() }),
      /failed read/,
    )
  }
  assert.equal(failedCalls, MAX_VIDEO_BYTES / MAX_VIDEO_RANGE_BYTES)
  await assert.rejects(failingBudget({ start: 0, end: 0, total: MAX_VIDEO_BYTES, signal: freshSignal() }), BudgetExceeded)
  assert.equal(failedCalls, MAX_VIDEO_BYTES / MAX_VIDEO_RANGE_BYTES)
  assertNonOverlapping(calls)
})

test('enforces the request cap for sequential reads and counts failed requests', async () => {
  const total = 7 * 1024 * 1024
  const source = makeSource(total)
  const { calls, read } = recordingReader(source)
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()
  const chunk = 512 * 1024

  for (let i = 0; i < MAX_VIDEO_REQUESTS; i++) {
    const start = i * chunk
    const bytes = await budgeted({ start, end: start + chunk - 1, total, signal })
    assert.deepEqual(bytes, source.subarray(start, start + chunk))
  }
  assert.equal(calls.length, MAX_VIDEO_REQUESTS)
  await assert.rejects(budgeted({ start: MAX_VIDEO_REQUESTS * chunk, end: MAX_VIDEO_REQUESTS * chunk + 99, total, signal }), BudgetExceeded)
  assert.equal(calls.length, MAX_VIDEO_REQUESTS)

  let failures = 0
  const failingBudget = videoBudget({ total: 1024 * 1024, read: async () => {
    failures++
    throw new Error('failed read')
  } })
  for (let i = 0; i < MAX_VIDEO_REQUESTS; i++) {
    await assert.rejects(failingBudget({ start: 0, end: 127, total: 1024 * 1024, signal: freshSignal() }), /failed read/)
  }
  assert.equal(failures, MAX_VIDEO_REQUESTS)
  await assert.rejects(failingBudget({ start: 0, end: 127, total: 1024 * 1024, signal: freshSignal() }), BudgetExceeded)
  assert.equal(failures, MAX_VIDEO_REQUESTS)
  assertNonOverlapping(calls)
})

test('abort rejects before dispatch, during reads, on cache hits, and discards aborted bytes', async () => {
  const total = 2 * 1024 * 1024
  const source = makeSource(total)
  let calls = 0
  const read: ReadRange = async ({ start, end }) => {
    calls++
    return source.subarray(start, end + 1)
  }
  const budgeted = videoBudget({ total, read })

  const aborted = new AbortController()
  aborted.abort()
  await assert.rejects(
    budgeted({ start: 0, end: 99, total, signal: aborted.signal }),
    error => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(calls, 0)

  const reason = new Error('custom stop')
  const custom = new AbortController()
  custom.abort(reason)
  await assert.rejects(budgeted({ start: 0, end: 99, total, signal: custom.signal }), error => error === reason)

  const seed = await budgeted({ start: 0, end: 99, total, signal: freshSignal() })
  assert.equal(seed.length, 100)
  assert.equal(calls, 1)
  await assert.rejects(
    budgeted({ start: 0, end: 99, total, signal: aborted.signal }),
    error => error instanceof Error && error.name === 'AbortError',
  )
  assert.equal(calls, 1)

  let pendingCalls = 0
  let release!: () => void
  const slowRead: ReadRange = async ({ start, end }) => {
    pendingCalls++
    if (pendingCalls === 1) await new Promise<void>(resolve => { release = resolve })
    return source.subarray(start, end + 1)
  }
  const slowBudget = videoBudget({ total, read: slowRead })
  const controller = new AbortController()
  const pending = slowBudget({ start: 1024 * 1024, end: 1024 * 1024 + 99, total, signal: controller.signal })
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(pendingCalls, 1)
  controller.abort()
  await assert.rejects(
    pending,
    error => error instanceof Error && error.name === 'AbortError',
  )
  release()
  await new Promise<void>(resolve => setImmediate(resolve))

  const retried = await slowBudget({ start: 1024 * 1024, end: 1024 * 1024 + 99, total, signal: freshSignal() })
  assert.deepEqual(retried, source.subarray(1024 * 1024, 1024 * 1024 + 100))
  assert.equal(pendingCalls, 2)
})

test('random access remains capped, exact and non-overlapping', async () => {
  const total = 6 * 1024 * 1024
  const source = makeSource(total)
  const { calls, read } = recordingReader(source)
  const budgeted = videoBudget({ total, read })
  const signal = freshSignal()
  let state = 0x12345678
  let successes = 0
  let exceeded = 0

  for (let i = 0; i < 30; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    const start = state % total
    const length = 1 + ((state >>> 8) % (200 * 1024))
    const end = Math.min(total - 1, start + length - 1)
    try {
      const bytes = await budgeted({ start, end, total, signal })
      assert.equal(bytes.length, end - start + 1)
      assert.deepEqual(bytes, source.subarray(start, end + 1))
      successes++
    } catch (error) {
      assert.ok(error instanceof BudgetExceeded)
      exceeded++
    }
  }

  assert.ok(successes > 0)
  assert.ok(exceeded > 0)
  assert.ok(calls.length <= MAX_VIDEO_REQUESTS)
  assert.ok(calls.reduce((sum, [start, end]) => sum + end - start + 1, 0) <= MAX_VIDEO_BYTES)
  assertNonOverlapping(calls)
})
