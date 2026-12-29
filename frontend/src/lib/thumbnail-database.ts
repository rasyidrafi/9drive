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

async function transaction<T>(work: (tables: Stores) => Promise<T>) {
  pending ??= openDatabase().catch((error: unknown) => {
    pending = undefined
    throw error
  })
  const db = await pending
  const tx = db.transaction(stores, 'readwrite')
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

async function indexFor(ids: string[], binding: string) {
  const scope = await scopeFor(binding)
  return await transaction(async tables => {
    let budget = await readBudget(tables)
    if (binding !== thumbnailBinding()) return
    if (budget?.scope !== scope) {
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
  })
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

export async function storedThumbnail(snapshot: ThumbnailIndex, cover: Cover) {
  return await optionalRead(transaction(async tables => {
    if (!await activeBudget(tables, snapshot)) return
    const entry = await readKey<Metadata>(tables.index, cover.id)
    if (entry?.revision !== cover.revision || entry.bytes !== cover.bytes) return
    const blob = await result<unknown>(tables.data.get(cover.id))
    if (!(blob instanceof Blob) || blob.size !== cover.bytes || blob.type !== 'image/webp') return
    tables.index.put({ ...entry, touched: Date.now() })
    return blob
  }))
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
export async function discardObservedThumbnail(snapshot: ThumbnailIndex, id: string) {
  await transaction(async tables => {
    const budget = await activeBudget(tables, snapshot)
    if (!budget) return
    const entry = await readKey<Metadata>(tables.index, id)
    if (!entry || entry.revision !== snapshot.revisions.get(id)) return
    remove(tables, { budget, entry })
    tables.state.put(budget, currentKey)
  }).catch(() => undefined)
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
