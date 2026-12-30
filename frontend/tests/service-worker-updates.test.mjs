import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  RELOAD_GUARD_KEY,
  UPDATE_INTERVAL_MS,
  registerServiceWorker,
  shouldReloadForUpdate,
  watchServiceWorkerUpdates,
} from '../src/lib/service-worker-updates.ts'

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

function fakeRegistration() {
  const state = { updates: 0, failNext: false }
  return {
    state,
    update: async () => {
      state.updates += 1
      if (state.failNext) {
        state.failNext = false
        throw new Error('offline')
      }
    },
  }
}

function fakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    map,
    getItem: key => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, String(value))
    },
  }
}

function fakeContainer(controller) {
  const listeners = new Map()
  return {
    controller,
    addEventListener: (type, fn) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn])
    },
    removeEventListener: (type, fn) => {
      listeners.set(type, (listeners.get(type) ?? []).filter(candidate => candidate !== fn))
    },
    emit: type => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn()
    },
  }
}

function fakeDocument() {
  const listeners = new Map()
  return {
    visibilityState: 'visible',
    addEventListener: (type, fn) => {
      listeners.set(type, [...(listeners.get(type) ?? []), fn])
    },
    removeEventListener: (type, fn) => {
      listeners.set(type, (listeners.get(type) ?? []).filter(candidate => candidate !== fn))
    },
    emit: type => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn()
    },
  }
}

function fakeTimers() {
  const timers = []
  return {
    timers,
    setIntervalFn: (fn, ms) => {
      const timer = { fn, ms, cleared: false }
      timers.push(timer)
      return timer
    },
    clearIntervalFn: timer => {
      if (timer) timer.cleared = true
    },
  }
}

function watchRevision({ controlled = true, storage = fakeStorage(), now = () => 1000000 } = {}) {
  const container = fakeContainer(controlled ? {} : null)
  const doc = fakeDocument()
  const timers = fakeTimers()
  const registration = fakeRegistration()
  const calls = { reloads: 0 }
  const stop = watchServiceWorkerUpdates(Promise.resolve(registration), {
    storage,
    reload: () => {
      calls.reloads += 1
    },
    now,
    container,
    documentRef: doc,
    setIntervalFn: timers.setIntervalFn,
    clearIntervalFn: timers.clearIntervalFn,
  })
  return { container, doc, timers, registration, storage, calls, stop }
}

test('reload guard allows the first update and blocks immediate repeats', () => {
  assert.equal(shouldReloadForUpdate(100000, null), true)
  assert.equal(shouldReloadForUpdate(100000, 100000), false)
  assert.equal(shouldReloadForUpdate(159999, 100000), false)
  assert.equal(shouldReloadForUpdate(160000, 100000), true)
  assert.equal(shouldReloadForUpdate(100000, Number.NaN), true)
})

test('controlled page reloads when the new worker takes control, then defers repeats', () => {
  let nowMs = 1000000
  const watcher = watchRevision({ now: () => nowMs })

  watcher.container.emit('controllerchange')
  assert.equal(watcher.calls.reloads, 1)
  assert.equal(watcher.storage.map.get(RELOAD_GUARD_KEY), '1000000')

  watcher.container.emit('controllerchange')
  assert.equal(watcher.calls.reloads, 1)

  nowMs += 61000
  watcher.container.emit('controllerchange')
  assert.equal(watcher.calls.reloads, 2)
  watcher.stop()
})

test('tab deferred by a sibling tab reload catches up on its next check', async () => {
  let nowMs = 2000000
  const storage = fakeStorage()
  const first = watchRevision({ storage, now: () => nowMs })
  const second = watchRevision({ storage, now: () => nowMs })

  first.container.emit('controllerchange')
  assert.equal(first.calls.reloads, 1)

  second.container.emit('controllerchange')
  assert.equal(second.calls.reloads, 0)

  nowMs += 123000
  second.timers.timers[0].fn()
  await flush()
  assert.equal(second.calls.reloads, 1)
  first.stop()
  second.stop()
})

test('first install claiming an uncontrolled page arms but does not reload it', () => {
  const watcher = watchRevision({ controlled: false })
  watcher.container.emit('controllerchange')
  assert.equal(watcher.calls.reloads, 0)
  watcher.container.emit('controllerchange')
  assert.equal(watcher.calls.reloads, 1)
  watcher.stop()
})

test('rechecks at start, on visibility return and on the interval; stop detaches everything', async () => {
  const watcher = watchRevision()
  await flush()
  assert.equal(watcher.registration.state.updates, 1)
  assert.equal(watcher.timers.timers[0].ms, UPDATE_INTERVAL_MS)

  watcher.doc.visibilityState = 'hidden'
  watcher.doc.emit('visibilitychange')
  await flush()
  assert.equal(watcher.registration.state.updates, 1)

  watcher.doc.visibilityState = 'visible'
  watcher.doc.emit('visibilitychange')
  await flush()
  assert.equal(watcher.registration.state.updates, 2)

  watcher.timers.timers[0].fn()
  await flush()
  assert.equal(watcher.registration.state.updates, 3)

  watcher.stop()
  assert.equal(watcher.timers.timers[0].cleared, true)
  watcher.container.emit('controllerchange')
  watcher.doc.emit('visibilitychange')
  watcher.timers.timers[0].fn()
  await flush()
  assert.equal(watcher.calls.reloads, 0)
  assert.equal(watcher.registration.state.updates, 3)
})

test('a failed update check is swallowed and watching continues', async () => {
  const watcher = watchRevision()
  await flush()
  watcher.registration.state.failNext = true
  watcher.doc.emit('visibilitychange')
  await flush()
  assert.equal(watcher.registration.state.updates, 2)
  watcher.doc.emit('visibilitychange')
  await flush()
  assert.equal(watcher.registration.state.updates, 3)
  watcher.stop()
})

test('registers /sw.js bypassing the HTTP cache and degrades without support', () => {
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const oldDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const seen = []
  const container = fakeContainer(null)
  try {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        serviceWorker: {
          register: (url, options) => {
            seen.push([url, options])
            return Promise.resolve(fakeRegistration())
          },
          controller: null,
          addEventListener: container.addEventListener,
          removeEventListener: container.removeEventListener,
        },
      },
    })
    Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument() })

    const stop = registerServiceWorker()
    assert.equal(seen.length, 1)
    assert.equal(seen[0][0], '/sw.js')
    assert.deepEqual(seen[0][1], { scope: '/', updateViaCache: 'none' })
    stop()

    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} })
    assert.equal(typeof registerServiceWorker(), 'function')
  } finally {
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator)
    else delete globalThis.navigator
    if (oldDocument) Object.defineProperty(globalThis, 'document', oldDocument)
    else delete globalThis.document
  }
})
