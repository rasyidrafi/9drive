import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { cachedThumbnail, type ThumbnailCacheFile } from '../src/modules/files/thumbnail-cache.js'

const ENV_KEYS = [
  'THUMBNAIL_CACHE_DIR',
  'THUMBNAIL_CACHE_TTL_MS',
  'THUMBNAIL_CACHE_MAX_BYTES',
  'THUMBNAIL_CACHE_MAX_ENTRIES',
  'THUMBNAIL_CACHE_MAX_ENTRY_BYTES',
] as const

function webp(fill = 0x61, length = 20) {
  const data = Buffer.alloc(length, fill)
  data.write('RIFF', 0, 'ascii')
  data.writeUInt32LE(length - 8, 4)
  data.write('WEBP', 8, 'ascii')
  return data
}

let sequence = 0
function makeFile(overrides: Partial<ThumbnailCacheFile> = {}): ThumbnailCacheFile {
  sequence += 1
  return {
    id: `file-${sequence}`,
    userId: `user-${sequence}`,
    connectedAccountId: `account-${sequence}`,
    providerFileId: `provider-${sequence}`,
    updatedAt: new Date('2025-01-01T00:00:00.000Z'),
    sizeBytes: 123n,
    mimeType: 'image/png',
    ...overrides,
  }
}

async function setup(t: any, env: Record<string, string | undefined> = {}) {
  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  const root = await fs.mkdtemp(path.join(tmpdir(), 'thumbnail-cache-'))
  const dir = path.join(root, 'nested', 'cache')
  for (const key of ENV_KEYS) delete process.env[key]
  Object.assign(process.env, env)
  if (env.THUMBNAIL_CACHE_DIR === undefined) process.env.THUMBNAIL_CACHE_DIR = dir
  else if (env.THUMBNAIL_CACHE_DIR) process.env.THUMBNAIL_CACHE_DIR = env.THUMBNAIL_CACHE_DIR
  t.after(async () => {
    for (const key of ENV_KEYS) {
      const value = saved[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  return { root, dir }
}

function deferred<T = any>() {
  let resolve!: (value: T) => void
  let reject!: (error: any) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))
async function waitFor(predicate: () => boolean) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    if (predicate()) return
    await tick()
  }
  throw new Error('Timed out waiting for condition')
}
async function entries(dir: string) {
  return (await fs.readdir(dir)).filter((name) => name.endsWith('.webp'))
}
async function backdate(dir: string, name: string, ageMs: number) {
  const when = new Date(Date.now() - ageMs)
  await fs.utimes(path.join(dir, name), when, when)
}

test('disabled without THUMBNAIL_CACHE_DIR: produce runs with the caller signal', async (t) => {
  await setup(t, { THUMBNAIL_CACHE_DIR: '' })
  delete process.env.THUMBNAIL_CACHE_DIR
  const controller = new AbortController()
  let seenSignal: AbortSignal | undefined
  let calls = 0
  const file = makeFile()
  const data = webp()
  const produce = async (signal: AbortSignal) => { calls += 1; seenSignal = signal; return data }
  assert.deepEqual(await cachedThumbnail(file, controller.signal, produce), data)
  assert.deepEqual(await cachedThumbnail(file, controller.signal, produce), data)
  assert.equal(calls, 2)
  assert.equal(seenSignal, controller.signal)
})

test('miss produces and stores privately; hit serves without producing', async (t) => {
  const { dir } = await setup(t)
  const file = makeFile()
  const data = webp()
  let calls = 0
  const out = await cachedThumbnail(file, new AbortController().signal, async () => { calls += 1; return data })
  assert.deepEqual(out, data)
  assert.equal(calls, 1)

  const names = await entries(dir)
  assert.equal(names.length, 1)
  assert.match(names[0], /^v1-[0-9a-f]{64}\.webp$/)
  assert.ok(!names[0].includes(file.id) && !names[0].includes(file.userId))
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700)
  assert.equal((await fs.stat(path.join(dir, names[0]))).mode & 0o777, 0o600)
  // No temp files are left behind after the atomic publish.
  assert.deepEqual(await fs.readdir(dir), names)

  const again = await cachedThumbnail(file, new AbortController().signal, async () => {
    throw new Error('must not produce on a hit')
  })
  assert.deepEqual(again, data)
})

test('every key field invalidates: owner, account, provider id, updatedAt, size, mime', async (t) => {
  const { dir } = await setup(t)
  const signal = new AbortController().signal
  const base = makeFile()
  let calls = 0
  const produce = async () => { calls += 1; return webp(calls) }
  await cachedThumbnail(base, signal, produce)
  await cachedThumbnail(base, signal, produce)
  assert.equal(calls, 1)

  const variants: ThumbnailCacheFile[] = [
    { ...base, id: 'other-file' },
    { ...base, userId: 'other-user' },
    { ...base, connectedAccountId: 'other-account' },
    { ...base, providerFileId: 'other-provider-file' },
    { ...base, updatedAt: new Date('2025-01-01T00:00:01.000Z') },
    { ...base, sizeBytes: 124n },
    { ...base, mimeType: 'image/jpeg' },
  ]
  for (const variant of variants) {
    await cachedThumbnail(variant, signal, produce)
  }
  assert.equal(calls, 1 + variants.length)
  assert.equal((await entries(dir)).length, 1 + variants.length)
})

test('concurrent callers share one production and one stored entry', async (t) => {
  const { dir } = await setup(t)
  const file = makeFile()
  const gate = deferred()
  const data = webp(0x62)
  let calls = 0
  const produce = async () => { calls += 1; return gate.promise }
  const waiters = Array.from({ length: 3 }, () => cachedThumbnail(file, new AbortController().signal, produce))
  await waitFor(() => calls === 1)
  gate.resolve(data)
  const results = await Promise.all(waiters)
  for (const result of results) assert.deepEqual(result, data)
  assert.equal(calls, 1)
  assert.equal((await entries(dir)).length, 1)
})

test('a disconnecting waiter rejects promptly without cancelling shared work', async (t) => {
  const { dir } = await setup(t)
  const file = makeFile()
  const gate = deferred()
  const data = webp(0x63)
  let calls = 0
  let producerSignal: AbortSignal | undefined
  const produce = async (signal: AbortSignal) => { calls += 1; producerSignal = signal; return gate.promise }

  const leaving = new AbortController()
  const staying = new AbortController()
  const gone = cachedThumbnail(file, leaving.signal, produce)
  const kept = cachedThumbnail(file, staying.signal, produce)
  await waitFor(() => calls === 1)
  leaving.abort()
  await assert.rejects(gone, (error: any) => error?.name === 'AbortError')
  assert.equal(producerSignal?.aborted, false)
  gate.resolve(data)
  assert.deepEqual(await kept, data)
  assert.equal(calls, 1)
  // Produced bytes were still cached for the next caller.
  assert.deepEqual(await cachedThumbnail(file, staying.signal, async () => webp(0x7a)), data)
  assert.equal((await entries(dir)).length, 1)
})

test('the last disconnecting waiter cancels production; nothing is cached', async (t) => {
  const { dir } = await setup(t)
  const file = makeFile()
  let calls = 0
  let producerAborted = false
  const produce = async (signal: AbortSignal) => {
    calls += 1
    if (calls === 1) {
      return new Promise<Buffer>((_resolve, reject) => {
        signal.addEventListener('abort', () => { producerAborted = true; reject(signal.reason) }, { once: true })
      })
    }
    return webp(0x64)
  }
  const controller = new AbortController()
  const pending = cachedThumbnail(file, controller.signal, produce)
  await waitFor(() => calls === 1)
  controller.abort()
  await assert.rejects(pending, (error: any) => error?.name === 'AbortError')
  await tick()
  assert.equal(producerAborted, true)

  const data = await cachedThumbnail(file, new AbortController().signal, produce)
  assert.equal(calls, 2)
  assert.deepEqual(data, webp(0x64))
  assert.equal((await entries(dir)).length, 1)
})

test('producer errors reach every waiter, are not cached, and can be retried', async (t) => {
  const { dir } = await setup(t)
  const file = makeFile()
  const gate = deferred<void>()
  const failure = new Error('provider down')
  let calls = 0
  const produce = async () => {
    calls += 1
    if (calls === 1) {
      await gate.promise
      throw failure
    }
    return webp(0x65)
  }
  const signal = new AbortController().signal
  const waiters = [cachedThumbnail(file, signal, produce), cachedThumbnail(file, signal, produce)]
  await waitFor(() => calls === 1)
  gate.resolve(undefined)
  const settled = await Promise.allSettled(waiters)
  assert.ok(settled.every((result) => result.status === 'rejected' && result.reason === failure))
  assert.equal(calls, 1)
  assert.deepEqual(await fs.readdir(dir).catch(() => []), [])

  assert.deepEqual(await cachedThumbnail(file, signal, produce), webp(0x65))
  assert.equal(calls, 2)
})

test('already-aborted signal never invokes produce', async (t) => {
  await setup(t)
  const controller = new AbortController()
  controller.abort()
  let calls = 0
  await assert.rejects(
    cachedThumbnail(makeFile(), controller.signal, async () => { calls += 1; return webp() }),
    (error: any) => error?.name === 'AbortError',
  )
  assert.equal(calls, 0)
})

test('expired entries are treated as misses', async (t) => {
  const { dir } = await setup(t, { THUMBNAIL_CACHE_TTL_MS: '1000' })
  const signal = new AbortController().signal
  const file = makeFile()
  let calls = 0
  const produce = async () => { calls += 1; return webp(calls) }
  await cachedThumbnail(file, signal, produce)
  const [name] = await entries(dir)
  await backdate(dir, name, 10_000)
  assert.deepEqual(await cachedThumbnail(file, signal, produce), webp(2))
  assert.equal(calls, 2)
})

test('size bound evicts oldest entries first', async (t) => {
  const { dir } = await setup(t, {
    THUMBNAIL_CACHE_MAX_BYTES: '40',
    THUMBNAIL_CACHE_MAX_ENTRY_BYTES: '100',
  })
  const signal = new AbortController().signal
  const files = [makeFile(), makeFile(), makeFile()]
  const names: string[] = []
  let calls = 0
  const produce = async () => { calls += 1; return webp(0x66) } // 20 bytes each; bound holds two
  for (const [index, file] of files.entries()) {
    await cachedThumbnail(file, signal, produce)
    const present = await entries(dir)
    const newest = present.filter((name) => !names.includes(name))
    assert.equal(newest.length, 1)
    names.push(newest[0])
    await backdate(dir, newest[0], (files.length - index) * 10_000)
  }
  const present = await entries(dir)
  assert.equal(present.length, 2)
  assert.ok(!present.includes(names[0]))
  assert.ok(present.includes(names[1]) && present.includes(names[2]))

  // The evicted file is produced again; survivors are hits.
  const before = calls
  await cachedThumbnail(files[0], signal, produce)
  assert.equal(calls, before + 1)
  await cachedThumbnail(files[2], signal, produce)
  assert.equal(calls, before + 1)
})

test('entry-count bound evicts oldest entries first', async (t) => {
  const { dir } = await setup(t, { THUMBNAIL_CACHE_MAX_ENTRIES: '1' })
  const signal = new AbortController().signal
  const first = makeFile()
  const second = makeFile()
  await cachedThumbnail(first, signal, async () => webp(0x67))
  const [firstName] = await entries(dir)
  await backdate(dir, firstName, 10_000)
  await cachedThumbnail(second, signal, async () => webp(0x68))
  const present = await entries(dir)
  assert.equal(present.length, 1)
  assert.ok(!present.includes(firstName))
})

test('oversized and non-WebP results are returned but never stored', async (t) => {
  const { dir } = await setup(t, { THUMBNAIL_CACHE_MAX_ENTRY_BYTES: '16' })
  const signal = new AbortController().signal
  const big = makeFile()
  const notWebp = makeFile()
  let bigCalls = 0
  let plainCalls = 0
  const bigData = webp(0x69, 20)
  assert.deepEqual(await cachedThumbnail(big, signal, async () => { bigCalls += 1; return bigData }), bigData)
  await cachedThumbnail(big, signal, async () => { bigCalls += 1; return bigData })
  assert.equal(bigCalls, 2)

  const plain = Buffer.from('not a webp payload at all')
  assert.deepEqual(await cachedThumbnail(notWebp, signal, async () => { plainCalls += 1; return plain }), plain)
  await cachedThumbnail(notWebp, signal, async () => { plainCalls += 1; return plain })
  assert.equal(plainCalls, 2)
  assert.deepEqual(await fs.readdir(dir).catch(() => []), [])
})

test('corrupt and symlinked entries are misses, never served', async (t) => {
  const { root, dir } = await setup(t)
  const signal = new AbortController().signal
  const file = makeFile()
  let calls = 0
  const produce = async () => { calls += 1; return webp(0x6a + calls) }
  await cachedThumbnail(file, signal, produce)
  const [name] = await entries(dir)
  const target = path.join(root, 'outside.webp')
  await fs.writeFile(target, webp(0x7b))

  await fs.writeFile(path.join(dir, name), Buffer.from('garbage-bytes'))
  assert.equal((await cachedThumbnail(file, signal, produce))[8], 0x57) // 'W' of a fresh WebP, not garbage
  assert.equal(calls, 2)

  await fs.unlink(path.join(dir, name))
  await fs.symlink(target, path.join(dir, name))
  assert.deepEqual(await cachedThumbnail(file, signal, produce), webp(0x6d))
  assert.equal(calls, 3)
  assert.ok(!(await fs.lstat(path.join(dir, name))).isSymbolicLink())
})

test('cache IO failures fail open to produce', async (t) => {
  const { root } = await setup(t)
  const blocker = path.join(root, 'blocker')
  await fs.writeFile(blocker, 'a file, not a directory')
  process.env.THUMBNAIL_CACHE_DIR = path.join(blocker, 'cache')
  const file = makeFile()
  const data = webp(0x6e)
  let calls = 0
  const produce = async () => { calls += 1; return data }
  assert.deepEqual(await cachedThumbnail(file, new AbortController().signal, produce), data)
  assert.deepEqual(await cachedThumbnail(file, new AbortController().signal, produce), data)
  assert.equal(calls, 2)
})
