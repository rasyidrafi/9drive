import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createThumbnailScheduler } from '../src/lib/thumbnail-scheduler.ts'

const image = (value = 'image') => new Blob([value], { type: 'image/webp' })
const ready = (blob = image()) => ({ blob, retryAfter: null })
const pending = (retryAfter = null) => ({ blob: null, retryAfter })
const error = (status, retryAfter = null) => Object.assign(new Error(`HTTP ${status}`), { status, retryAfter })

function clock() {
  let time = Date.UTC(2026, 0, 1)
  let lastId = 0
  const timers = new Map()
  return {
    now: () => time,
    setTimer(callback, delay, kind = 'retry') {
      const id = ++lastId
      timers.set(id, { callback, at: time + delay, kind })
      return id
    },
    clearTimer: (id) => timers.delete(id),
    get delays() { return [...timers.values()].filter(({ kind }) => kind === 'retry').map(({ at }) => at - time).sort((a, b) => a - b) },
    advance(ms) {
      const target = time + ms
      while (true) {
        const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
        if (!next || next[1].at > target) break
        timers.delete(next[0])
        time = next[1].at
        next[1].callback()
      }
      time = target
    },
  }
}

function setup(options = {}) {
  const time = clock()
  const calls = []
  const tickets = []
  const requestTimeoutMs = options.requestTimeoutMs ?? 30_000
  const scheduler = createThumbnailScheduler({
    budget: () => ({ limit: 3, prefetch: true }),
    now: time.now, random: () => 0,
    setTimer: (callback, delay) => time.setTimer(callback, delay, delay === requestTimeoutMs ? 'timeout' : 'retry'),
    clearTimer: time.clearTimer,
    request: (path, signal) => new Promise((resolve, reject) => {
      const call = { path, signal, resolve, reject }
      calls.push(call)
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
    }),
    ...options,
  })
  function schedule(path, priority = 'visible', options) {
    const ticket = scheduler.schedule({ path, priority, readyOnly: options?.readyOnly })
    // Avoid unhandled rejections for deliberately cancelled test tickets.
    ticket.ready.catch(() => {})
    tickets.push(ticket)
    return ticket
  }
  onTestFinished(() => tickets.forEach(ticket => ticket.cancel()))
  return { calls, time, schedule, refreshBudget: scheduler.refreshBudget, stats: scheduler.stats }
}

test('visible requests are FIFO, outrank queued prefetch, and reserve capacity', async () => {
  const h = setup()
  const first = h.schedule('v1')
  h.schedule('v2')
  h.schedule('v3')
  h.schedule('p1', 'prefetch')
  h.schedule('v4')
  assert.deepEqual(h.calls.map(call => call.path), ['v1', 'v2', 'v3'])

  h.calls[0].resolve(ready())
  await first.ready
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['v1', 'v2', 'v3', 'v4'])
  h.calls[1].resolve(ready())
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['v1', 'v2', 'v3', 'v4', 'p1'])
})

test('ready-only probes stay responsive while cold People renders use one foreground slot', async () => {
  const probes = []
  const h = setup({
    requestReady: (path, signal) => new Promise(resolve => probes.push({ path, signal, resolve })),
  })
  const firstCold = h.schedule('people-cold-1', 'visible', { readyOnly: true })
  h.schedule('people-cold-2', 'visible', { readyOnly: true })
  h.schedule('people-cold-3', 'visible', { readyOnly: true })
  assert.deepEqual(probes.map(call => call.path), ['people-cold-1', 'people-cold-2', 'people-cold-3'])

  for (const probe of probes) probe.resolve(pending())
  await nextTurn()
  assert.equal(h.calls.length, 1, 'only one probe miss starts an ordinary cold request')
  assert.equal(h.calls[0].path, 'people-cold-1')

  const warm = h.schedule('people-ready', 'visible', { readyOnly: true })
  assert.equal(probes[3].path, 'people-ready')
  probes[3].resolve(ready(image('already ready')))
  assert.equal(await (await warm.ready).text(), 'already ready')
  assert.equal(h.calls.length, 1, 'the ready hit does not start a cold request')

  const secondCold = h.schedule('people-cancelled', 'visible', { readyOnly: true })
  probes[4].resolve(pending())
  await nextTurn()
  secondCold.cancel()
  await assert.rejects(secondCold.ready, { name: 'AbortError' })
  assert.equal(h.calls.length, 1, 'a cancelled queued cold request never reaches the server')

  firstCold.cancel()
  assert.equal(h.calls[0].signal.aborted, true, 'cancelling an active cold request aborts the ordinary fetch')
  await assert.rejects(firstCold.ready, { name: 'AbortError' })
})

test('promoting a queued cold People prefetch puts it ahead of other prefetch work', async () => {
  const probes = []
  const h = setup({ requestReady: (path, signal) => new Promise(resolve => probes.push({ path, signal, resolve })) })
  const blocker = h.schedule('blocker')
  h.schedule('blocker-2')
  const cold = h.schedule('cold-prefetch', 'prefetch', { readyOnly: true })
  h.schedule('waiting-prefetch', 'prefetch')
  probes[0].resolve(pending())
  await nextTurn()
  assert.equal(h.calls[2].path, 'waiting-prefetch')
  assert.equal(h.stats().queuedCold, 1)

  cold.promote()
  h.calls[0].resolve(ready())
  await blocker.ready
  await nextTurn()
  assert.equal(h.calls[3].path, 'cold-prefetch', 'promoted cold work starts before another prefetch')
  cold.cancel()
  await assert.rejects(cold.ready, { name: 'AbortError' })
})

test('cold prefetch obeys a tightened budget and does not restart while speculation is disabled', async () => {
  const probes = []
  let policy = { limit: 2, prefetch: true }
  const h = setup({
    budget: () => policy,
    requestReady: (path, signal) => new Promise(resolve => probes.push({ path, signal, resolve })),
  })
  const blocker = h.schedule('blocker')
  const cold = h.schedule('cold-prefetch', 'prefetch', { readyOnly: true })
  probes[0].resolve(pending())
  await nextTurn()
  assert.equal(h.calls[1].path, 'cold-prefetch')

  policy = { limit: 1, prefetch: false }
  h.refreshBudget()
  assert.equal(h.calls[1].signal.aborted, true)
  await nextTurn()
  assert.equal(h.stats().queuedCold, 1)
  h.calls[0].resolve(ready())
  await blocker.ready
  await nextTurn()
  assert.equal(h.calls.length, 2, 'disabled prefetch does not restart a cold job')
  assert.equal(h.stats().queuedCold, 1)
  cold.cancel()
  await assert.rejects(cold.ready, { name: 'AbortError' })
})

test('queued visible cold work counts once while a visible cold holder is active', async () => {
  const probes = []
  const h = setup({ requestReady: (path, signal) => new Promise(resolve => probes.push({ path, signal, resolve })) })
  const activeCold = h.schedule('active-visible-cold', 'visible', { readyOnly: true })
  probes[0].resolve(pending())
  await nextTurn()

  const queuedCold = h.schedule('queued-visible-cold-1', 'visible', { readyOnly: true })
  probes[1].resolve(pending())
  await nextTurn()
  h.schedule('queued-visible-cold-2', 'visible', { readyOnly: true })
  probes[2].resolve(pending())
  await nextTurn()
  assert.equal(h.stats().queuedCold, 2)

  const firstPrefetch = h.schedule('prefetch-1', 'prefetch')
  const secondPrefetch = h.schedule('prefetch-2', 'prefetch')
  h.refreshBudget()
  assert.equal(h.calls[1].signal.aborted, false, 'queued cold demand does not churn a prefetch slot')
  assert.equal(h.calls[2].signal.aborted, false, 'only one visible cold job can be runnable')

  activeCold.cancel()
  queuedCold.cancel()
  firstPrefetch.cancel()
  secondPrefetch.cancel()
})

test('a waiting visible cold job preempts an active cold prefetch even with spare capacity', async () => {
  const probes = []
  const h = setup({ requestReady: (path, signal) => new Promise(resolve => probes.push({ path, signal, resolve })) })
  const prefetch = h.schedule('active-cold-prefetch', 'prefetch', { readyOnly: true })
  probes[0].resolve(pending())
  await nextTurn()
  const activePrefetch = h.calls[0]

  h.schedule('waiting-visible-cold', 'visible', { readyOnly: true })
  probes[1].resolve(pending())
  await nextTurn()
  assert.equal(activePrefetch.signal.aborted, true, 'visible cold work reclaims the single cold slot')
  assert.equal(h.calls[1].path, 'waiting-visible-cold', 'visible cold work starts with general capacity still spare')
  assert.equal(h.stats().queuedCold, 1, 'preempted cold prefetch stays queued under its prefetch priority')

  prefetch.cancel()
})

test('only spare capacity is used for prefetch and queued promotion jumps speculative work', async () => {
  const h = setup({ budget: () => ({ limit: 2, prefetch: true }) })
  h.schedule('v1')
  h.schedule('v2')
  h.schedule('older', 'prefetch')
  const promoted = h.schedule('promoted', 'prefetch')
  promoted.promote()
  promoted.promote()
  h.calls[0].resolve(ready())
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['v1', 'v2', 'promoted'])
  h.calls[1].resolve(ready())
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['v1', 'v2', 'promoted', 'older'])
})

test('a visible tile preempts speculative work at a one-slot budget and speculation resumes', async () => {
  const h = setup({ budget: () => ({ limit: 1, prefetch: true }) })
  const prefetch = h.schedule('prefetch', 'prefetch')
  const visible = h.schedule('visible')
  assert.equal(h.calls[0].signal.aborted, true)
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['prefetch', 'visible'])
  h.calls[1].resolve(ready(image('visible')))
  assert.equal(await (await visible.ready).text(), 'visible')
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['prefetch', 'visible', 'prefetch'])
  h.calls[2].resolve(ready(image('prefetch')))
  assert.equal(await (await prefetch.ready).text(), 'prefetch')
})

test('promotion while an aborted prefetch is settling restarts it as visible', async () => {
  let policy = { limit: 1, prefetch: true }
  const h = setup({ budget: () => policy })
  const p = h.schedule('prefetch', 'prefetch')
  policy = { limit: 1, prefetch: false }
  h.refreshBudget()
  assert.equal(h.calls[0].signal.aborted, true)
  p.promote()
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), ['prefetch', 'prefetch'])
  h.calls[1].resolve(ready())
  assert.equal((await p.ready).type, 'image/webp')
})

test('a preempted first attempt does not expire while data saver defers speculation', async () => {
  let policy = { limit: 1, prefetch: true }
  const h = setup({ budget: () => policy })
  const p = h.schedule('prefetch', 'prefetch')
  policy = { limit: 1, prefetch: false }
  h.refreshBudget()
  await nextTurn()
  h.time.advance(6 * 60_000)
  p.promote()
  assert.deepEqual(h.calls.map(call => call.path), ['prefetch', 'prefetch'])
  h.calls[1].resolve(ready())
  await p.ready
})

test('data-saver budget defers speculation until promotion or a network change', async () => {
  let policy = { limit: 1, prefetch: false }
  const h = setup({ budget: () => policy })
  const promoted = h.schedule('promoted', 'prefetch')
  h.schedule('later', 'prefetch')
  assert.equal(h.calls.length, 0)
  promoted.promote()
  assert.equal(h.calls[0].path, 'promoted')
  h.calls[0].resolve(ready())
  await promoted.ready
  await nextTurn()
  assert.equal(h.calls.length, 1)
  policy = { limit: 2, prefetch: true }
  h.refreshBudget()
  assert.equal(h.calls[1].path, 'later')
})

test('actual network hints disable prefetch on data saver and a change event resumes it', async () => {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const connection = new EventTarget()
  connection.saveData = true
  connection.effectiveType = '4g'
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { connection, hardwareConcurrency: 8, deviceMemory: 8 } })
  onTestFinished(() => {
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator)
    else delete globalThis.navigator
  })
  const h = setup({ budget: undefined, observeNetwork: true })
  const p = h.schedule('p', 'prefetch')
  assert.equal(h.calls.length, 0)
  connection.saveData = false
  connection.dispatchEvent(new Event('change'))
  assert.equal(h.calls[0].path, 'p')
  h.calls[0].resolve(ready())
  await p.ready
})

test('3g and low-memory devices start at two requests rather than the normal three', async () => {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  onTestFinished(() => {
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator)
    else delete globalThis.navigator
  })
  for (const device of [
    { connection: { effectiveType: '3g' }, hardwareConcurrency: 8, deviceMemory: 8 },
    { connection: { effectiveType: '4g' }, hardwareConcurrency: 8, deviceMemory: 2 },
    { connection: { effectiveType: '4g' }, hardwareConcurrency: 2, deviceMemory: 8 },
  ]) {
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: device })
    const h = setup({ budget: undefined })
    h.schedule('one')
    h.schedule('two')
    h.schedule('three')
    assert.deepEqual(h.calls.map(call => call.path), ['one', 'two'])
  }
})

test('cancellation drops queued work, promptly releases an aborted slot, and ignores a late result', async () => {
  const calls = []
  const h = setup({
    budget: () => ({ limit: 1, prefetch: true }),
    // Deliberately misbehaving transport: it sees abort but does not settle.
    request: (path, signal) => new Promise(resolve => calls.push({ path, signal, resolve })),
  })
  const a = h.schedule('active')
  const b = h.schedule('queued')
  const c = h.schedule('next')
  b.cancel()
  b.cancel()
  a.cancel()
  await assert.rejects(a.ready, { name: 'AbortError' })
  await assert.rejects(b.ready, { name: 'AbortError' })
  assert.equal(calls[0].signal.aborted, true)
  await nextTurn()
  assert.deepEqual(calls.map(call => call.path), ['active', 'next'])
  calls[0].resolve(ready(image('too late')))
  await nextTurn()
  assert.deepEqual(calls.map(call => call.path), ['active', 'next'])
  calls[1].resolve(ready(image('next')))
  assert.equal(await (await c.ready).text(), 'next')
})

test('202 and transient errors release slots and honor Retry-After plus jitter', async () => {
  const h = setup({ budget: () => ({ limit: 1, prefetch: true }), random: () => 0.5 })
  const a = h.schedule('a')
  const b = h.schedule('b')
  h.calls[0].resolve(pending('7'))
  await nextTurn()
  assert.deepEqual(h.time.delays, [7250])
  assert.equal(h.calls[1].path, 'b') // pending retries do not occupy a slot
  h.calls[1].resolve(ready())
  await b.ready
  h.time.advance(7249)
  assert.equal(h.calls.length, 2)
  h.time.advance(1)
  assert.equal(h.calls[2].path, 'a')
  const httpDate = new Date(h.time.now() + 11_000).toUTCString()
  h.calls[2].reject(error(503, httpDate))
  await nextTurn()
  // HTTP dates have one-second resolution (the clock is at .250 seconds).
  assert.deepEqual(h.time.delays, [11_250])
  h.time.advance(11_249)
  assert.equal(h.calls.length, 3)
  h.time.advance(1)
  assert.equal(h.calls[3].path, 'a')
  h.calls[3].resolve(ready())
  await a.ready
})

test('promotion during backoff preserves Retry-After and cancellation clears the timer', async () => {
  const h = setup()
  const p = h.schedule('p', 'prefetch')
  h.calls[0].resolve(pending('15'))
  await nextTurn()
  p.promote()
  assert.deepEqual(h.time.delays, [15_000])
  h.time.advance(14_999)
  assert.equal(h.calls.length, 1)
  p.cancel()
  await assert.rejects(p.ready, { name: 'AbortError' })
  assert.deepEqual(h.time.delays, [])
  h.time.advance(60_000)
  assert.equal(h.calls.length, 1)
})

test('retry attempts and delay budget are bounded without violating Retry-After', async () => {
  const h = setup({ maxAttempts: 3 })
  const a = h.schedule('a')
  h.calls[0].resolve(pending())
  await nextTurn()
  assert.deepEqual(h.time.delays, [2000])
  h.time.advance(2000)
  h.calls[1].resolve(pending())
  await nextTurn()
  assert.deepEqual(h.time.delays, [4000])
  h.time.advance(4000)
  h.calls[2].resolve(pending())
  await assert.rejects(a.ready, /still pending/)
  assert.deepEqual(h.time.delays, [])

  const capped = setup({ maxElapsedMs: 10_000 })
  const b = capped.schedule('b')
  capped.calls[0].reject(error(429, '60'))
  await assert.rejects(b.ready, { status: 429 })
  assert.deepEqual(capped.time.delays, [])
})

test('permanent errors fail once; network and selected HTTP errors retry', async () => {
  for (const status of [400, 401, 403, 404, 409, 410, 415, 422, 501]) {
    const h = setup()
    const ticket = h.schedule(String(status))
    h.calls[0].reject(error(status))
    await assert.rejects(ticket.ready, { status })
    assert.deepEqual(h.time.delays, [])
  }
  for (const transient of [new TypeError('network'), ...[408, 425, 429, 500, 502, 503, 504].map(status => error(status))]) {
    const h = setup()
    const ticket = h.schedule('retry')
    h.calls[0].reject(transient)
    await nextTurn()
    assert.deepEqual(h.time.delays, [2000])
    h.time.advance(2000)
    assert.equal(h.calls.length, 2)
    h.calls[1].resolve(ready())
    await ticket.ready
  }
})

test('pressure reduces parallelism and six successes cautiously restore it', async () => {
  const h = setup()
  for (const path of 'abcdefghij') h.schedule(path)
  assert.deepEqual(h.calls.map(call => call.path), ['a', 'b', 'c'])
  h.calls[0].reject(error(429))
  await nextTurn()
  assert.equal(h.calls.length, 3)
  for (let i = 1; i <= 5; i++) {
    h.calls[i].resolve(ready())
    await nextTurn()
    assert.equal(h.calls.length, i + 3) // remains at two active requests
  }
  h.calls[6].resolve(ready())
  await nextTurn()
  assert.deepEqual(h.calls.map(call => call.path), [...'abcdefghij']) // restored to three
})

test('stalled transports time out, release capacity and retry without accepting late results', async () => {
  const calls = []
  const h = setup({
    budget: () => ({ limit: 1, prefetch: true }), requestTimeoutMs: 1000,
    request: (path, signal) => new Promise(resolve => calls.push({ path, signal, resolve })),
  })
  const stuck = h.schedule('stuck')
  const other = h.schedule('other')
  h.time.advance(1000)
  await nextTurn()
  assert.equal(calls[0].signal.aborted, true)
  assert.deepEqual(calls.map(call => call.path), ['stuck', 'other'])
  assert.equal(h.stats().requestsTimedOut, 1)
  assert.equal(h.stats().pressureEvents, 1)
  assert.equal(h.stats().retriesScheduled, 1)
  calls[0].resolve(ready(image('late')))
  calls[1].resolve(ready(image('other')))
  assert.equal(await (await other.ready).text(), 'other')
  await nextTurn()
  h.time.advance(2000)
  assert.equal(calls[2].path, 'stuck')
  calls[2].resolve(ready(image('retry')))
  assert.equal(await (await stuck.ready).text(), 'retry')
})

test('diagnostics are bounded aggregates of queue wait, retries and pressure, without paths', async () => {
  const h = setup({ budget: () => ({ limit: 1, prefetch: true }) })
  const a = h.schedule('/private/path/a')
  h.schedule('/private/path/b')
  const c = h.schedule('/private/path/c')
  h.time.advance(100)
  h.calls[0].resolve(ready())
  await a.ready
  await nextTurn()
  h.time.advance(200)
  h.calls[1].reject(error(429))
  await nextTurn()
  h.calls[2].resolve(ready())
  await c.ready
  await nextTurn()
  assert.deepEqual(h.stats(), {
    requestsStarted: 3, requestsTimedOut: 0, jobsSucceeded: 2, jobsFailed: 0, jobsCancelled: 0,
    retriesScheduled: 1, pressureEvents: 1, queueWaitSamples: 3, queueWaitTotalMs: 400, queueWaitMaxMs: 300,
    active: 0, queuedVisible: 0, queuedPrefetch: 0, queuedCold: 0,
  })
  assert.doesNotMatch(JSON.stringify(h.stats()), /private|\/path/)
  const snapshot = h.stats()
  snapshot.requestsStarted = -1
  assert.equal(h.stats().requestsStarted, 3) // callers cannot mutate the counters
})

test('promotion retains time already spent queued for wait diagnostics', async () => {
  const h = setup({ budget: () => ({ limit: 1, prefetch: true }) })
  const first = h.schedule('first')
  const p = h.schedule('prefetch', 'prefetch')
  h.time.advance(100)
  p.promote()
  h.time.advance(100)
  h.calls[0].resolve(ready())
  await first.ready
  await nextTurn()
  assert.equal(h.stats().queueWaitTotalMs, 200)
})

test('aggregate durations saturate rather than overflow', async () => {
  let now = 0
  const h = setup({ budget: () => ({ limit: 1, prefetch: true }), now: () => now })
  const first = h.schedule('first')
  h.schedule('second')
  now = Number.MAX_SAFE_INTEGER
  h.calls[0].resolve(ready())
  await first.ready
  await nextTurn()
  h.schedule('third')
  now *= 2
  h.calls[1].resolve(ready())
  await nextTurn()
  assert.equal(h.stats().queueWaitTotalMs, Number.MAX_SAFE_INTEGER)
  assert.equal(h.stats().queueWaitMaxMs, Number.MAX_SAFE_INTEGER)
})
