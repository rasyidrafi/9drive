import { getSessionId, getStoredUser } from './auth'
import { sha256 } from './browser-artifact'

const databaseName = '9drive.private-covers'
const metadata = 'metadata'
const images = 'images'
const accounting = 'accounting'
const stores = [metadata, images, accounting]
const currentKey = 'current'
const byAccess = 'access'
const maxEntries = 4096
const normalBytes = 268_435_456
const compactBytes = 67_108_864
const lowMemoryGB = 4
const maxReadMs = 250
const maxOpenMs = 500
const touchDelayMs = 1000
const maxTouchGroups = 4

type Metadata = { id: string; revision: string; bytes: number; touched: number }
type Budget = { scope: string; epoch: string; bytes: number; count: number }
type Stores = { index: IDBObjectStore; data: IDBObjectStore; state: IDBObjectStore }
export type ThumbnailIndex = { scope: string; epoch: string; binding: string; revisions: Map<string, string> }

let pending: Promise<IDBDatabase> | undefined
let fingerprint: { binding: string; hash: Promise<string> } | undefined

// WHY: Never store the session identifier, credentials, signed URLs or a shared public image.
// WHY: Re-read localStorage before committing, even if a cross-tab event hasn't been delivered.
export function thumbnailBinding(): string | undefined {
  try {
    const user = getStoredUser()
    const session = getSessionId()
    if (session === null || session === '' || !user || user.id === '' || (user.status ?? 'active') !== 'active') return
    return JSON.stringify([session, user.id, user.role])
  } catch { return }
}

function scopeFor(binding: string) {
  if (fingerprint?.binding !== binding) {
    fingerprint = { binding, hash: sha256(new TextEncoder().encode(binding)) }
  }
  return fingerprint.hash
}

function byteLimit() {
  const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory
  return memory !== undefined && memory < lowMemoryGB ? compactBytes : normalBytes
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1)
    let expired = false
    const timer = setTimeout(() => {
      expired = true
      reject(new Error('Cover storage did not open'))
    }, maxOpenMs)
    request.onupgradeneeded = () => {
      const db = request.result
      db.createObjectStore(metadata, { keyPath: 'id' }).createIndex(byAccess, 'touched')
      db.createObjectStore(images)
      db.createObjectStore(accounting)
    }
    request.onsuccess = () => {
      clearTimeout(timer)
      const db = request.result
      if (expired) { db.close(); return }
      db.onversionchange = () => { db.close(); pending = undefined }
      db.onclose = () => { pending = undefined }
      resolve(db)
    }
    request.onblocked = () => { expired = true; clearTimeout(timer); reject(new Error('Cover storage is busy')) }
    request.onerror = () => { clearTimeout(timer); reject(request.error ?? new Error('Cover storage unavailable')) }
  })
}

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Cover storage unavailable'))
  })
}

async function readKey<T>(store: IDBObjectStore, key: string) {
  const value = await result<unknown>(store.get(key))
  return value as T | undefined
}

async function transaction<T>(work: (tables: Stores) => Promise<T>, mode: IDBTransactionMode = 'readwrite') {
  pending ??= openDatabase().catch((error: unknown) => {
    pending = undefined
    throw error
  })
  const db = await pending
  const tx = db.transaction(stores, mode)
  const completed = new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onabort = () => reject(tx.error ?? new Error('Cover storage interrupted'))
  })
  try {
    const output = await work({ index: tx.objectStore(metadata), data: tx.objectStore(images), state: tx.objectStore(accounting) })
    await completed
    return output
  } catch (error) {
    try { tx.abort() } catch { /* WHY: IndexedDB can already have aborted. */ }
    await completed.catch(() => undefined)
    throw error
  }
}

async function optionalRead<T>(read: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([read, new Promise<undefined>(resolve => {
      timer = setTimeout(() => resolve(undefined), maxReadMs)
    })])
  } catch { return undefined }
  finally { clearTimeout(timer) }
}

function clear(tables: Stores) {
  tables.index.clear()
  tables.data.clear()
  tables.state.clear()
}

async function readBudget(tables: Stores): Promise<Budget | undefined> {
  const budget = await readKey<Budget>(tables.state, currentKey)
  if (!budget || typeof budget.epoch !== 'string' || typeof budget.scope !== 'string' || !Number.isSafeInteger(budget.bytes) || budget.bytes < 0 ||
      !Number.isSafeInteger(budget.count) || budget.count < 0) return
  return budget
}

async function indexInTransaction({ ids, binding, scope, initialize }: { ids: string[]; binding: string; scope: string; initialize: boolean }) {
  return await transaction(async tables => {
    let budget = await readBudget(tables)
    if (binding !== thumbnailBinding()) return
    if (budget?.scope !== scope) {
      if (!initialize) return
      clear(tables)
      budget = { scope, epoch: crypto.randomUUID(), bytes: 0, count: 0 }
      tables.state.put(budget, currentKey)
    }
    const revisions = new Map<string, string>()
    await Promise.all(ids.map(async id => {
      const entry = await readKey<Metadata>(tables.index, id)
      if (entry && /^[0-9a-f]{64}$/.test(entry.revision)) revisions.set(id, entry.revision)
    }))
    return { scope, binding, epoch: budget.epoch, revisions }
  }, initialize ? 'readwrite' : 'readonly')
}

async function indexFor(ids: string[], binding: string) {
  const scope = await scopeFor(binding)
  const existing = await indexInTransaction({ ids, binding, scope, initialize: false })
  if (existing || binding !== thumbnailBinding()) return existing
  return await indexInTransaction({ ids, binding, scope, initialize: true })
}

export async function thumbnailIndex(ids: string[], binding: string) {
  return await optionalRead(indexFor(ids, binding))
}

async function activeBudget(tables: Stores, snapshot: ThumbnailIndex) {
  const budget = await readBudget(tables)
  if (budget?.epoch !== snapshot.epoch || budget.scope !== snapshot.scope ||
      snapshot.binding !== thumbnailBinding()) return
  return budget
}

type Cover = { id: string; revision: string; bytes: number }

const touches = new Map<string, { snapshot: ThumbnailIndex; covers: Map<string, Cover> }>()
let touchTimer: ReturnType<typeof setTimeout> | undefined

function queueTouch(snapshot: ThumbnailIndex, cover: Cover) {
  const key = JSON.stringify([snapshot.binding, snapshot.epoch])
  let group = touches.get(key)
  if (!group) {
    if (touches.size >= maxTouchGroups) return
    group = { snapshot, covers: new Map() }
    touches.set(key, group)
  }
  if (group.covers.size < maxEntries || group.covers.has(cover.id)) group.covers.set(cover.id, cover)
  if (touchTimer !== undefined) return
  touchTimer = setTimeout(() => {
    touchTimer = undefined
    const pendingTouches = [...touches.values()]
    touches.clear()
    for (const pendingTouch of pendingTouches) {
      void transaction(async tables => {
        if (!await activeBudget(tables, pendingTouch.snapshot)) return
        const now = Date.now()
        await Promise.all([...pendingTouch.covers.values()].map(async item => {
          const entry = await readKey<Metadata>(tables.index, item.id)
          if (entry?.revision === item.revision && entry.bytes === item.bytes) tables.index.put({ ...entry, touched: now })
        }))
      }).catch(() => undefined)
    }
  }, touchDelayMs)
}

const maxReadGroup = 40
type ReadEntry = { cover: Cover; resolve: (blob: Blob | undefined) => void }
type ReadGroup = { snapshot: ThumbnailIndex; entries: ReadEntry[] }
const pendingReads = new Map<string, ReadGroup>()

async function readGroup(group: ReadGroup) {
  const blobs = await optionalRead(transaction(async tables => {
    if (!await activeBudget(tables, group.snapshot)) return
    return await Promise.all(group.entries.map(async ({ cover }) => {
      const entry = await readKey<Metadata>(tables.index, cover.id)
      if (entry?.revision !== cover.revision || entry.bytes !== cover.bytes) return
      const blob = await result<unknown>(tables.data.get(cover.id))
      if (!(blob instanceof Blob) || blob.size !== cover.bytes || blob.type !== 'image/webp') return
      return blob
    }))
  }, 'readonly'))
  for (const [index, { cover, resolve }] of group.entries.entries()) {
    const blob = blobs?.at(index)
    if (blob && group.snapshot.binding === thumbnailBinding()) {
      queueTouch(group.snapshot, cover)
      resolve(blob)
    } else resolve(undefined)
  }
}

export function storedThumbnail(snapshot: ThumbnailIndex, cover: Cover): Promise<Blob | undefined> {
  const key = JSON.stringify([snapshot.binding, snapshot.scope, snapshot.epoch])
  let group = pendingReads.get(key)
  if (!group || group.entries.length >= maxReadGroup) {
    group = { snapshot, entries: [] }
    pendingReads.set(key, group)
    const scheduled = group
    queueMicrotask(() => {
      if (pendingReads.get(key) === scheduled) pendingReads.delete(key)
      void readGroup(scheduled)
    })
  }
  return new Promise(resolve => { group.entries.push({ cover, resolve }) })
}

function remove(tables: Stores, { budget, entry }: { budget: Budget; entry: Metadata }) {
  tables.index.delete(entry.id)
  tables.data.delete(entry.id)
  budget.bytes -= entry.bytes
  budget.count--
}

async function trim(tables: Stores, { budget, limit }: { budget: Budget; limit: number }) {
  while (budget.bytes > limit || budget.count > maxEntries) {
    const oldest = await result(tables.index.index(byAccess).openCursor())
    if (!oldest) throw new Error('Inconsistent cover storage')
    remove(tables, { budget, entry: oldest.value as Metadata })
  }
}

async function write(snapshot: ThumbnailIndex, { cover, blob, limit }: { cover: Cover; blob: Blob; limit: number }) {
  await transaction(async tables => {
    const budget = await activeBudget(tables, snapshot)
    if (!budget) return
    const previous = await readKey<Metadata>(tables.index, cover.id)
    if (previous?.revision !== snapshot.revisions.get(cover.id) && previous?.revision !== cover.revision) return
    if (previous) remove(tables, { budget, entry: previous })
    budget.bytes += blob.size
    budget.count++
    await trim(tables, { budget, limit })
    tables.data.put(blob, cover.id)
    tables.index.put({ id: cover.id, revision: cover.revision, bytes: blob.size, touched: Date.now() })
    tables.state.put(budget, currentKey)
  })
}

export async function saveThumbnail(snapshot: ThumbnailIndex, { cover, blob }: { cover: Cover; blob: Blob }) {
  const limit = byteLimit()
  if (blob.size !== cover.bytes || blob.size > limit || blob.type !== 'image/webp') return
  try { await write(snapshot, { cover, blob, limit }) }
  catch (error) {
    if (error instanceof DOMException && error.name === 'QuotaExceededError') {
      await write(snapshot, { cover, blob, limit: Math.floor(limit / 2) }).catch(() => undefined)
    }
  }
}

// WHY: Only remove the observed revision. A missing tile must not fence the valid
// WHY: writes for every other file authorized in its batch.
export async function discardObservedThumbnail(snapshot: ThumbnailIndex, { id, revision }: { id: string; revision: string }) {
  await optionalRead(transaction(async tables => {
    const budget = await activeBudget(tables, snapshot)
    if (!budget) return
    const entry = await readKey<Metadata>(tables.index, id)
    if (!entry || entry.revision !== revision) return
    remove(tables, { budget, entry })
    tables.state.put(budget, currentKey)
  }))
}

export function posterKey(id: string) {
  return `poster:${id}`
}

// WHY: Change the write epoch atomically with local invalidation so a late tab cannot restore removed bytes.
export async function discardStoredThumbnails(ids?: readonly string[]) {
  await transaction(async tables => {
    const budget = await readBudget(tables)
    if (!ids || !budget) { clear(tables); return }
    for (const id of ids.flatMap(fileId => [fileId, posterKey(fileId)])) {
      const entry = await readKey<Metadata>(tables.index, id)
      if (entry) remove(tables, { budget, entry })
    }
    budget.epoch = crypto.randomUUID()
    tables.state.put(budget, currentKey)
  }).catch(() => undefined)
}
