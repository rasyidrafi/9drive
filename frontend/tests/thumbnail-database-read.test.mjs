import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

test('stored covers read concurrently and coalesce guarded access updates', async () => {
  const stores = new Map(['metadata', 'images', 'accounting'].map(name => [name, new Map()]))
  const modes = []
  const db = {
    transaction(_names, mode) {
      modes.push(mode)
      const tx = {
        objectStore(name) {
          const store = stores.get(name)
          return {
            get(key) {
              const request = {}
              queueMicrotask(() => { request.result = store.get(key); request.onsuccess?.() })
              return request
            },
            put(value, key) { store.set(key ?? value.id, value) },
            delete(key) { store.delete(key) },
            clear() { store.clear() },
          }
        },
        abort() { this.onabort?.() },
      }
      setTimeout(() => tx.oncomplete?.(), 0)
      return tx
    },
  }
  const previous = globalThis.indexedDB
  globalThis.indexedDB = { open() {
    const request = {}
    queueMicrotask(() => { request.result = db; request.onsuccess?.() })
    return request
  } }
  const stubs = {
    'auth.ts': `export const getSessionId = () => globalThis.__coverSession; export const getStoredUser = () => ({id:'owner'});`,
    'browser-artifact.ts': `export const sha256 = async () => 'scope';`,
  }
  try {
    globalThis.__coverSession = 'session'
    const bundle = await build({
      configFile: false, envFile: false, logLevel: 'warn',
      plugins: [{ name: 'storage-test-stubs', enforce: 'pre',
        resolveId(source, importer) {
          if (!importer?.endsWith('/thumbnail-database.ts')) return null
          const name = `${source.split('/').at(-1)}.ts`
          return name in stubs ? `\0stub:${name}` : null
        },
        load(id) { return id.startsWith('\0stub:') ? stubs[id.slice(6)] : null },
      }],
      build: { write: false, lib: { entry: fileURLToPath(new URL('../src/lib/thumbnail-database.ts', import.meta.url)), formats: ['es'] },
        rollupOptions: { output: { codeSplitting: false } } },
    })
    const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
    const storage = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
    const binding = storage.thumbnailBinding()
    const initial = await storage.thumbnailIndex(['one', 'two', 'poster:one'], binding)
    const revision = 'a'.repeat(64)
    const blob = new Blob(['x'], { type: 'image/webp' })
    for (const id of ['one', 'two', 'poster:one']) await storage.saveThumbnail(initial, { cover: { id, revision, bytes: 1 }, blob })
    modes.length = 0
    const snapshot = await storage.thumbnailIndex(['one', 'two', 'poster:one'], binding)
    const results = await Promise.all(['one', 'two', 'poster:one'].map(id => storage.storedThumbnail(snapshot, { id, revision, bytes: 1 })))
    assert.deepEqual(results.map(item => item?.size), [1, 1, 1])
    assert.deepEqual(modes, ['readonly', 'readonly'], 'one snapshot and one grouped read, with no writes before display')
    const independent = await Promise.all([
      storage.storedThumbnail(snapshot, { id: 'one', revision, bytes: 1 }),
      storage.storedThumbnail(snapshot, { id: 'two', revision: 'b'.repeat(64), bytes: 1 }),
      storage.storedThumbnail({ ...snapshot, binding: 'other-session' }, { id: 'one', revision, bytes: 1 }),
      storage.storedThumbnail({ ...snapshot, epoch: 'other-epoch' }, { id: 'one', revision, bytes: 1 }),
    ])
    assert.deepEqual(independent.map(item => item?.size), [1, undefined, undefined, undefined])
    assert.deepEqual(modes, ['readonly', 'readonly', 'readonly', 'readonly', 'readonly'], 'different sessions and epochs cannot share transactions')
    modes.splice(2)
    const bounded = await Promise.all(Array.from({ length: 41 }, () => storage.storedThumbnail(snapshot, { id: 'one', revision, bytes: 1 })))
    assert.ok(bounded.every(item => item?.size === 1))
    assert.deepEqual(modes, ['readonly', 'readonly', 'readonly', 'readonly'], 'groups are bounded at 40 entries')
    modes.splice(2)
    await new Promise(resolve => setTimeout(resolve, 1100))
    assert.deepEqual(modes, ['readonly', 'readonly', 'readwrite'])
    assert.ok(stores.get('metadata').get('one').touched > 0)
    assert.ok(stores.get('metadata').get('two').touched > 0)

    const newer = 'b'.repeat(64)
    await storage.saveThumbnail(snapshot, { cover: { id: 'one', revision: newer, bytes: 1 }, blob })
    await storage.discardObservedThumbnail(snapshot, { id: 'one', revision })
    assert.equal(stores.get('metadata').get('one').revision, newer, 'old observed revisions cannot delete newer writes')
    await storage.discardObservedThumbnail({ ...snapshot, epoch: 'other-epoch' }, { id: 'one', revision: newer })
    assert.equal(stores.get('metadata').get('one').revision, newer, 'an old epoch cannot delete current data')
    await storage.discardObservedThumbnail({ ...snapshot, binding: 'other-session' }, { id: 'one', revision: newer })
    assert.equal(stores.get('metadata').get('one').revision, newer, 'another owner/session cannot delete current data')
    await storage.discardObservedThumbnail(snapshot, { id: 'one', revision: newer })
    assert.equal(stores.get('metadata').has('one'), false, 'the observed newer revision can be removed')
    await storage.saveThumbnail(snapshot, { cover: { id: 'one', revision, bytes: 1 }, blob })
    await storage.storedThumbnail(snapshot, { id: 'one', revision, bytes: 1 })
    await storage.discardStoredThumbnails(['one'])
    await new Promise(resolve => setTimeout(resolve, 1100))
    assert.equal(stores.get('metadata').has('one'), false, 'late touches cannot restore invalidated entries')

    const current = await storage.thumbnailIndex(['two'], binding)
    stores.get('metadata').set('two', { ...stores.get('metadata').get('two'), touched: 1 })
    await storage.storedThumbnail(current, { id: 'two', revision, bytes: 1 })
    globalThis.__coverSession = 'new-session'
    await new Promise(resolve => setTimeout(resolve, 1100))
    assert.equal(stores.get('metadata').get('two').touched, 1, 'late touches cannot update a previous session')
  } finally {
    delete globalThis.__coverSession
    if (previous === undefined) delete globalThis.indexedDB
    else globalThis.indexedDB = previous
  }
})
