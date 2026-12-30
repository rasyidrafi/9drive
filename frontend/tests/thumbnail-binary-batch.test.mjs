import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn',
  plugins: [{ name: 'batch-api-stub', enforce: 'pre',
    resolveId(source, importer) { return importer?.endsWith('/thumbnail-binary-batch.ts') && source === './api' ? '\0batch-api' : null },
    load(id) { return id === '\0batch-api' ? 'export const apiBoundedBinary = (...args) => globalThis.__batchTransport(...args)' : null },
  }],
  build: { write: false, lib: { entry: fileURLToPath(new URL('../src/lib/thumbnail-binary-batch.ts', import.meta.url)), formats: ['es'] },
    rollupOptions: { output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { createThumbnailBinaryBatch } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

function response(parts) {
  const header = parts.length * 4
  const bytes = new Uint8Array(header + parts.reduce((sum, part) => sum + part.length, 0))
  const view = new DataView(bytes.buffer)
  let offset = header
  for (const [index, part] of parts.entries()) {
    view.setUint32(index * 4, part.length)
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}

test('batch delivery deduplicates, groups by session, handles zero and independent cancellation', async () => {
  const calls = []
  globalThis.__batchTransport = async (path, options) => {
    const items = JSON.parse(options.body).items
    calls.push({ path, items })
    return response(items.map(item => item.id === 'missing' ? [] : [item.id.charCodeAt(0)]))
  }
  try {
    const batch = createThumbnailBinaryBatch('/bytes')
    const signal = new AbortController()
    const cancel = new AbortController()
    const request = (id, binding = 'session', controller = signal) => batch.request({ value: { id }, key: id, binding, bytes: 1, signal: controller.signal })
    const first = request('a')
    const duplicate = request('a')
    const cancelled = request('a', 'session', cancel)
    cancel.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    const missing = request('missing')
    const other = request('z', 'other')
    assert.equal(await (await first).text(), 'a')
    assert.equal(await (await duplicate).text(), 'a')
    assert.equal(await missing, undefined)
    assert.equal(await (await other).text(), 'z')
    assert.equal(calls.length, 2)
    assert.deepEqual(calls.map(call => call.items.map(item => item.id)), [['a', 'missing'], ['z']])
  } finally { delete globalThis.__batchTransport }
})

test('malformed lengths and trailing bytes reject the whole batch', async () => {
  const batch = createThumbnailBinaryBatch('/bytes')
  const controller = new AbortController()
  try {
    for (const bytes of [new Uint8Array(3), response([[1, 2]]), new Uint8Array([0, 0, 0, 0, 1])]) {
      globalThis.__batchTransport = async () => bytes
      await assert.rejects(batch.request({ value: { id: 'a' }, key: 'a', binding: 'session', bytes: 1, signal: controller.signal }))
    }
  } finally { delete globalThis.__batchTransport }
})
