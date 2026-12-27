import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { createStarStore } from '../src/lib/starred-files.ts'

const key = '9drive:stars:alice'

function setup({ server = [], legacy, read, write, lock } = {}) {
  const remote = new Set(server)
  const local = new Map([['9drive:stars:bob', '["bobs-file"]'], ['9drive:stars:undefined', '["unknown-file"]']])
  if (legacy !== undefined) local.set(key, JSON.stringify(legacy))
  const calls = []
  let account = 'alice'
  const dependencies = {
    currentUserId: () => account,
    read: async () => {
      calls.push('read')
      return read ? read(remote) : [...remote]
    },
    write: async (ids, starred) => {
      calls.push([ids, starred])
      if (write) return write(remote, ids, starred)
      let count = 0
      for (const id of ids) {
        if (remote.has(id) === starred) continue
        if (starred) remote.add(id)
        else remote.delete(id)
        count++
      }
      return count
    },
    storage: {
      getItem: (name) => local.get(name) ?? null,
      setItem: (name, value) => local.set(name, value),
      removeItem: (name) => local.delete(name),
    },
    lock,
  }
  const store = createStarStore(account, dependencies)
  return { local, calls, store, newStore: () => createStarStore(account, dependencies), changeAccount: (userId) => { account = userId } }
}

test('imports only the current account key, deduplicates and bounds each batch, and does not replay', async () => {
  const ids = Array.from({ length: 105 }, (_, i) => `file-${i}`)
  const { calls, local, store } = setup({ server: ['already-starred'], legacy: [...ids, 'already-starred', 'file-1', 5, '', 'a'.repeat(192)] })

  const first = store.reload()
  assert.equal(store.reload(), first)
  await first
  assert.deepEqual(calls, ['read', [ids.slice(0, 100), true], [ids.slice(100), true], 'read'])
  assert.deepEqual(store.getSnapshot().stars, new Set(['already-starred', ...ids]))
  assert.equal(local.has(key), false)
  assert.equal(local.get('9drive:stars:bob'), '["bobs-file"]')
  assert.equal(local.get('9drive:stars:undefined'), '["unknown-file"]')

  assert.equal(await store.toggleStar('file-0'), true)
  await store.reload()
  assert.deepEqual(calls.slice(-2), [[['file-0'], false], 'read'])
  assert.equal(store.getSnapshot().stars.has('file-0'), false)
})

test('keeps legacy data after a partial import and only retries unconfirmed IDs', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `file-${i}`)
  let fail = true
  const { calls, local, store } = setup({
    server: ['account-star'], legacy: ids,
    write(set, batch, starred) {
      if (batch.includes('file-100') && fail) throw new Error('offline')
      for (const id of batch) starred ? set.add(id) : set.delete(id)
      return batch.length
    },
  })

  await store.reload()
  assert.equal(local.get(key), '["file-100"]')
  assert.deepEqual(store.getSnapshot().stars, new Set(['account-star', ...ids.slice(0, 100)]))
  assert.equal(store.getSnapshot().migrationFailed, true)
  assert.match(store.getSnapshot().error, /import/)
  assert.equal(await store.toggleStar('account-star'), true)
  assert.equal(await store.toggleStar('file-0'), true)

  fail = false
  calls.length = 0
  await store.reload()
  assert.deepEqual(calls, ['read', [['file-100'], true], 'read'])
  assert.equal(store.getSnapshot().migrationFailed, false)
  assert.equal(store.getSnapshot().stars.has('file-0'), false)
  assert.equal(local.has(key), false)
})

test('does not send another legacy batch or clear storage after an account switch', async () => {
  const ids = Array.from({ length: 101 }, (_, i) => `file-${i}`)
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { calls, local, store, changeAccount } = setup({ legacy: ids, write() { started.resolve(); return pending.promise } })
  const running = store.reload()
  await started.promise
  changeAccount('bob')
  pending.resolve(100)
  await running
  assert.deepEqual(calls, ['read', [ids.slice(0, 100), true]])
  assert.equal(store.getSnapshot().stars, null)
  assert.equal(local.get(key), JSON.stringify(ids))
})

test('keeps legacy data if the server cannot confirm the import', async () => {
  let reads = 0
  const { calls, local, store } = setup({
    server: ['already-starred'],
    legacy: ['already-starred', 'pending-confirmation', 'trashed'],
    read(remote) {
      if (++reads === 2) throw new Error('confirmation failed')
      return [...remote]
    },
    write(remote, ids) {
      if (!ids.includes('pending-confirmation')) return 0
      remote.add('pending-confirmation')
      return 1
    },
  })
  await store.reload()
  assert.equal(store.getSnapshot().migrationFailed, true)
  assert.equal(local.get(key), '["pending-confirmation","trashed"]')
  await store.reload()
  assert.deepEqual(calls, ['read', [['pending-confirmation', 'trashed'], true], 'read', 'read', [['trashed'], true], 'read'])
  assert.deepEqual(store.getSnapshot().stars, new Set(['already-starred', 'pending-confirmation']))
  assert.equal(local.get(key), '["trashed"]')
})

test('does not replay a fully acknowledged batch if the confirmation read fails', async () => {
  let reads = 0
  const { calls, local, store } = setup({
    legacy: ['imported'],
    read(remote) {
      if (++reads === 2) throw new Error('confirmation failed')
      return [...remote]
    },
  })
  await store.reload()
  assert.equal(local.has(key), false)
  assert.deepEqual(store.getSnapshot().stars, new Set(['imported']))
  assert.equal(await store.toggleStar('imported'), true)
  await store.reload()
  assert.deepEqual(calls, ['read', [['imported'], true], 'read', [['imported'], false], 'read'])
  assert.deepEqual(store.getSnapshot().stars, new Set())
})

test('does not erase changes to the legacy key while an import is running', async () => {
  const { local, store } = setup({
    legacy: ['first'],
    write(remote, ids, starred) {
      for (const id of ids) starred ? remote.add(id) : remote.delete(id)
      if (ids.includes('first') && starred) local.set(key, '["first","new"]')
      return ids.length
    },
  })
  await store.reload()
  assert.equal(local.get(key), '["first","new"]')
  assert.equal(store.getSnapshot().migrationFailed, true)
  assert.equal(await store.toggleStar('first'), true)
  assert.equal(local.get(key), '["new"]')
  await store.reload()
  assert.deepEqual(store.getSnapshot().stars, new Set(['new']))
  assert.equal(local.has(key), false)
})

test('serializes migration across stores when a browser lock is available', async () => {
  let queued = Promise.resolve()
  const { calls, store, newStore } = setup({
    legacy: ['migration'],
    lock(name, task) {
      assert.equal(name, key)
      queued = queued.then(task)
      return queued
    },
  })
  const other = newStore()
  await Promise.all([store.reload(), other.reload()])
  assert.deepEqual(calls, ['read', [['migration'], true], 'read', 'read'])
  assert.deepEqual(other.getSnapshot().stars, new Set(['migration']))
})

test('preserves confirmed stars after refresh and mutation failures', async () => {
  let failRead = false
  const { store } = setup({
    server: ['original'],
    read: (remote) => { if (failRead) throw new Error('read failure'); return [...remote] },
    write: () => { throw new Error('write failure') },
  })
  await store.reload()
  failRead = true
  await store.reload()
  assert.match(store.getSnapshot().error, /load/)
  assert.deepEqual(store.getSnapshot().stars, new Set(['original']))
  assert.equal(await store.toggleStar('original'), false)
  assert.match(store.getSnapshot().error, /remove/)
  assert.deepEqual(store.getSnapshot().stars, new Set(['original']))
})

test('reconciles a no-op PATCH and never displays an ineligible file as starred', async () => {
  const { local, store } = setup({ legacy: ['trashed'], write: () => 0 })
  await store.reload()
  assert.equal(local.get(key), '["trashed"]')
  assert.equal(store.getSnapshot().migrationFailed, false)
  assert.deepEqual(store.getSnapshot().stars, new Set())
  assert.equal(await store.toggleStar('trashed'), false)
  assert.match(store.getSnapshot().error, /star this file/)
  assert.deepEqual(store.getSnapshot().stars, new Set())
})

test('retains only skipped IDs and imports them when they become active after restore', async () => {
  let trashed = true
  const { calls, local, store, newStore } = setup({
    server: ['account-star'],
    legacy: ['account-star', 'active', 'restorable'],
    write(remote, ids, starred) {
      const eligible = ids.filter((id) => !trashed || id !== 'restorable')
      for (const id of eligible) starred ? remote.add(id) : remote.delete(id)
      return eligible.length
    },
  })
  await store.reload()
  assert.deepEqual(store.getSnapshot().stars, new Set(['account-star', 'active']))
  assert.equal(store.getSnapshot().error, '')
  assert.equal(local.get(key), '["restorable"]')
  assert.equal(await store.toggleStar('active'), true)
  assert.equal(await store.toggleStar('another'), true)
  assert.equal(local.get(key), '["restorable"]')

  trashed = false
  calls.length = 0
  const revisited = newStore()
  await revisited.reload()
  assert.deepEqual(calls, ['read', [['restorable'], true], 'read'])
  assert.deepEqual(revisited.getSnapshot().stars, new Set(['account-star', 'another', 'restorable']))
  assert.equal(local.has(key), false)
})

test('queues one more read if a restore finishes during an in-flight migration', async () => {
  let trashed = true
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  const { calls, local, store } = setup({
    legacy: ['restorable'],
    async write(remote, [id]) {
      if (trashed) {
        started.resolve()
        await pending.promise
        return 0
      }
      remote.add(id)
      return 1
    },
  })
  const beforeRestore = store.reload()
  await started.promise
  trashed = false
  const afterRestore = store.revalidate()
  assert.equal(store.revalidate(), afterRestore)
  pending.resolve()
  await Promise.all([beforeRestore, afterRestore])
  assert.deepEqual(calls, ['read', [['restorable'], true], 'read', 'read', [['restorable'], true], 'read'])
  assert.deepEqual(store.getSnapshot().stars, new Set(['restorable']))
  assert.equal(local.has(key), false)
})

test('a reload started during an edit waits for the confirmed write', async () => {
  const pending = Promise.withResolvers()
  const { calls, store } = setup({
    write: async (remote, [id]) => { await pending.promise; remote.add(id); return 1 },
  })
  await store.reload()
  const save = store.toggleStar('file')
  const reload = store.reload()
  assert.equal(await store.toggleStar('another'), false)
  assert.deepEqual(calls, ['read', [['file'], true]])
  pending.resolve()
  assert.equal(await save, true)
  await reload
  assert.deepEqual(calls, ['read', [['file'], true], 'read'])
  assert.deepEqual(store.getSnapshot().stars, new Set(['file']))
})
