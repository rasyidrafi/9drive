import { apiBoundedBinary } from './api'

const maxItems = 12
const maxConcurrent = 2
const maxBytes = 4_194_304
const lengthBytes = 4

type Request<T> = { value: T; key: string; binding: string; bytes: number; signal: AbortSignal }
type Waiter = { signal: AbortSignal; resolve: (value: Blob | undefined) => void; reject: (error: unknown) => void; abort: () => void }
type Entry<T> = { value: T; key: string; binding: string; bytes: number; waiters: Set<Waiter>; controller?: AbortController }

function abortError() { return new DOMException('Aborted', 'AbortError') }

export function createThumbnailBinaryBatch<T>(path: string) {
  const queued = new Map<string, Entry<T>>()
  const active = new Map<string, Entry<T>>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let running = 0

  function finish(entry: Entry<T>, { result, error }: { result?: Blob; error?: unknown }) {
    if (active.get(entry.key) === entry) active.delete(entry.key)
    for (const waiter of entry.waiters) {
      waiter.signal.removeEventListener('abort', waiter.abort)
      if (error !== undefined) waiter.reject(error)
      else waiter.resolve(result)
    }
    entry.waiters.clear()
  }

  async function send(entries: Entry<T>[]) {
    const controller = new AbortController()
    for (const entry of entries) { entry.controller = controller; active.set(entry.key, entry) }
    try {
      const data = await apiBoundedBinary(path, {
        method: 'POST', cache: 'no-store', signal: controller.signal,
        body: JSON.stringify({ items: entries.map(entry => entry.value) }),
        limit: maxBytes + lengthBytes * entries.length,
      })
      const header = lengthBytes * entries.length
      if (data.length < header) throw new Error('Incomplete thumbnail batch')
      const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
      const lengths = entries.map((entry, index) => {
        const length = view.getUint32(index * lengthBytes)
        if (length !== 0 && length !== entry.bytes) throw new Error('Invalid thumbnail length')
        return length
      })
      if (lengths.reduce((sum, length) => sum + length, header) !== data.length) throw new Error('Invalid thumbnail batch')
      let offset = header
      for (const [index, entry] of entries.entries()) {
        const length = lengths.at(index) ?? 0
        const blob = length ? new Blob([data.slice(offset, offset + length)], { type: 'image/webp' }) : undefined
        offset += length
        finish(entry, { result: blob })
      }
    } catch (error) {
      for (const entry of entries) finish(entry, { error })
    }
  }

  function flush() {
    timer = undefined
    while (queued.size && running < maxConcurrent) {
      const entries: Entry<T>[] = []
      let bytes = 0
      let binding: string | undefined
      for (const entry of queued.values()) {
        if (binding !== undefined && binding !== entry.binding) continue
        if (entries.length >= maxItems || bytes + entry.bytes > maxBytes) continue
        binding = entry.binding
        entries.push(entry)
        bytes += entry.bytes
        queued.delete(entry.key)
      }
      if (!entries.length) break
      running++
      void send(entries).finally(() => { running--; if (queued.size && timer === undefined) timer = setTimeout(flush, 0) })
    }
  }

  function join(target: Entry<T>, signal: AbortSignal) {
    return new Promise<Blob | undefined>((resolve, reject) => {
      const waiter: Waiter = { signal, resolve, reject, abort() {
        target.waiters.delete(waiter)
        reject(abortError())
        if (!target.waiters.size) {
          queued.delete(target.key)
          const controller = target.controller
          if (controller && [...active.values()].filter(item => item.controller === controller).every(item => !item.waiters.size)) controller.abort()
        }
      } }
      target.waiters.add(waiter)
      signal.addEventListener('abort', waiter.abort, { once: true })
    })
  }

  function findEntry({ value, binding, bytes }: Request<T>, unique: string) {
    let entry = queued.get(unique) ?? active.get(unique)
    if (entry?.controller?.signal.aborted) { active.delete(unique); entry = undefined }
    if (entry && entry.bytes !== bytes) throw new Error('Conflicting thumbnail receipt')
    if (!entry) {
      entry = { value, key: unique, binding, bytes, waiters: new Set() }
      queued.set(unique, entry)
    }
    return entry
  }

  function request(input: Request<T>): Promise<Blob | undefined> {
    if (input.signal.aborted) return Promise.reject(abortError())
    if (!Number.isSafeInteger(input.bytes) || input.bytes < 1 || input.bytes > maxBytes) return Promise.resolve(undefined)
    const unique = JSON.stringify([input.binding, input.key])
    let entry: Entry<T>
    try { entry = findEntry(input, unique) } catch (error) { return Promise.reject(error instanceof Error ? error : new Error('Invalid thumbnail request')) }
    const result = join(entry, input.signal)
    if (queued.has(unique) && timer === undefined) timer = setTimeout(flush, 0)
    return result
  }

  return { request }
}
