import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const stubs = {
  'api.ts': `export const requestThumbnail = (...args) => globalThis.__individual(...args);`,
  'thumbnail-binary-batch.ts': `export const createThumbnailBinaryBatch = () => ({ request: (...args) => globalThis.__localBytes(...args) });`,
  'thumbnail-database.ts': `export const thumbnailBinding = () => globalThis.__grantBinding;
    export const saveThumbnail = async () => {}; export const storedThumbnail = async () => undefined;`,
  'thumbnail-policy.ts': `export const canReuseSession = () => true;`,
  'thumbnail-queue.ts': `export const scheduleThumbnail = options => ({ ready: options.request(options.path, new AbortController().signal), promote() {}, cancel() {} });`,
}
const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{ name: 'local-grant-stubs', enforce: 'pre',
    resolveId(source, importer) {
      if (!importer?.endsWith('/thumbnail-grant.ts')) return null
      const name = `${source.split('/').at(-1)}.ts`
      return name in stubs ? `\0stub:${name}` : null
    },
    load(id) { return id.startsWith('\0stub:') ? stubs[id.slice(6)] : null },
  }],
  build: { write: false, lib: { entry: fileURLToPath(new URL('../src/lib/thumbnail-grant.ts', import.meta.url)), formats: ['es'] },
    rollupOptions: { output: { codeSplitting: false } } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { prepareCover } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

function webp(width = 8) {
  const bytes = new Uint8Array(30)
  const view = new DataView(bytes.buffer)
  bytes.set(Buffer.from('RIFF'), 0)
  view.setUint32(4, bytes.length - 8, true)
  bytes.set(Buffer.from('WEBPVP8X'), 8)
  view.setUint32(16, 10, true)
  bytes[24] = width - 1
  bytes[25] = (width - 1) >> 8
  bytes[27] = 7
  return new Blob([bytes], { type: 'image/webp' })
}
async function digest(blob) {
  return Buffer.from(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).toString('hex')
}

test('local cover validates digest and dimensions, and only zero-length misses use the individual path', async () => {
  globalThis.__grantBinding = 'session'
  const valid = webp()
  let individual = 0
  globalThis.__individual = async () => { individual++; return { blob: valid, retryAfter: null } }
  try {
    const cover = { id: 'file', state: 'ready', local: true, version: 'a'.repeat(64), revision: 'b'.repeat(64), bytes: valid.size, digest: await digest(valid) }
    const run = async item => (await prepareCover(item, { binding: 'session', memoryHit: false }))({ path: 'key', priority: 'visible' }).ready
    globalThis.__localBytes = async () => valid
    assert.equal((await run(cover)).blob.size, valid.size)
    assert.equal(individual, 0)
    globalThis.__localBytes = async () => undefined
    assert.equal((await run(cover)).blob.size, valid.size)
    assert.equal(individual, 1)
    globalThis.__localBytes = async () => valid
    await assert.rejects(run({ ...cover, digest: 'd'.repeat(64) }), /Invalid local thumbnail/)
    const oversized = webp(500)
    globalThis.__localBytes = async () => oversized
    await assert.rejects(run({ ...cover, digest: await digest(oversized) }), /Invalid local thumbnail/)
    globalThis.__localBytes = async () => { throw new Error('Malformed batch') }
    await assert.rejects(run(cover), /Malformed batch/)
    assert.equal(individual, 1)
    globalThis.__localBytes = async () => { globalThis.__grantBinding = 'other'; return valid }
    await assert.rejects(run(cover), { name: 'AbortError' })
  } finally { delete globalThis.__grantBinding; delete globalThis.__individual; delete globalThis.__localBytes }
})
