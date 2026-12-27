import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { afterAll, beforeAll, onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

let vite
let createUploadHasher, hashUploadContents
beforeAll(async () => {
  vite = await createServer({
    configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  const contentHash = await vite.ssrLoadModule('/src/modules/files/content-hash.ts')
  createUploadHasher = contentHash.createUploadHasher
  ;({ hashUploadContents } = await vite.ssrLoadModule('/src/modules/files/content-hash-core.ts'))
})
afterAll(() => vite?.close())

function stubGlobal(name, value) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value })
  onTestFinished(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor)
    else Reflect.deleteProperty(globalThis, name)
  })
}

test('the worker hashes exact bytes using bounded reads, including an empty file', async () => {
  const mib = 1024 * 1024
  const bytes = Buffer.alloc(5 * mib + 1, 0xaa)
  bytes[bytes.length - 1] = 0x10
  const lengths = []
  class SlicedFile extends File {
    arrayBuffer() { throw new Error('must not read the entire file') }
    slice(...args) {
      const chunk = super.slice(...args)
      lengths.push(chunk.size)
      return chunk
    }
  }
  const file = new SlicedFile([bytes], 'bytes.bin')
  assert.deepEqual(await hashUploadContents(file), { sha256: createHash('sha256').update(bytes).digest('hex') })
  assert.ok(lengths.length > 1 && Math.max(...lengths) <= 2 * mib)
  assert.equal(lengths.reduce((sum, length) => sum + length, 0), bytes.length)
  assert.deepEqual(await hashUploadContents(new File([], 'empty')), {
    sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  })
})

test('the batch reuses one worker and propagates read failures', async () => {
  const file = new File(['abc'], 'test')
  const expected = { sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad' }
  const instances = []
  stubGlobal('Worker', class {
    constructor(url, options) {
      assert.match(url.pathname, /\/content-hash\.worker\.ts$/)
      assert.equal(options.type, 'module')
      instances.push(this)
    }
    postMessage(input) {
      assert.ok(input === file)
      queueMicrotask(() => { this.onmessage({ data: this.used ? null : expected }); this.used = true })
    }
    terminate() { this.terminated = true }
  })
  const signal = new AbortController().signal
  const hasher = createUploadHasher(signal)
  assert.deepEqual(await hasher.hash(file), expected)
  await assert.rejects(hasher.hash(file), /worker failed/)
  hasher.close()
  assert.deepEqual(instances.map(instance => instance.terminated), [true])
})

test('aborting an active hash rejects immediately', async () => {
  const controller = new AbortController()
  let terminated = false
  let reads = 0
  stubGlobal('Worker', class {
    postMessage() {}
    terminate() { terminated = true }
  })
  class UnreadFile extends File {
    slice(...args) {
      reads += 1
      return super.slice(...args)
    }
  }
  const file = new UnreadFile(['abc'], 'test')
  const hasher = createUploadHasher(controller.signal)
  const result = hasher.hash(file)
  controller.abort()
  await assert.rejects(result, { name: 'AbortError' })
  hasher.close()
  assert.equal(terminated, true)
  assert.equal(reads, 0)
})
