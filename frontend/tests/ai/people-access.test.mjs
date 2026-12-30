import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

const sourcePath = fileURLToPath(new URL('../../src/modules/ai/people/access.ts', import.meta.url))
const result = await build({
  configFile: false, envFile: false, logLevel: 'silent',
  plugins: [{ name: 'api-stub', resolveId(id) { if (id === '@/lib/api') return '\0api' },
    load(id) { if (id === '\0api') return 'export const apiFetch = (...args) => globalThis.__peopleAccessFetch(...args)' } }],
  build: { write: false, lib: { entry: sourcePath, formats: ['es'] }, rollupOptions: { output: { codeSplitting: false } } },
})
const output = Array.isArray(result) ? result[0].output : result.output
const { getPeopleAccess } = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

test('access request is uncached, abortable and validates consent flags', async () => {
  const controller = new AbortController()
  globalThis.__peopleAccessFetch = async (path, options) => {
    assert.equal(path, '/system/ai/people/access')
    assert.equal(options.cache, 'no-store')
    assert.ok(options.signal === controller.signal)
    return { enabled: true, indexing: false }
  }
  assert.deepEqual(await getPeopleAccess(controller.signal), { enabled: true, indexing: false })
  globalThis.__peopleAccessFetch = async () => ({ enabled: true, indexing: 'true' })
  await assert.rejects(getPeopleAccess(controller.signal), /Invalid People access/)
  delete globalThis.__peopleAccessFetch
})

test('access, not health diagnostics, gates list rendering', async () => {
  const collections = await readFile(new URL('../../src/modules/ai/people/people-collections.ts', import.meta.url), 'utf8')
  const page = await readFile(new URL('../../src/modules/ai/people/page.tsx', import.meta.url), 'utf8')
  assert.match(collections, /peopleAllowed\(status\.access, status\.unavailable\)/)
  assert.match(collections, /getPeopleAccess\(controller\.signal\)/)
  assert.match(page, /status\.access === null && !status\.unavailable && !status\.accessError/)
  assert.match(collections, /discardPeopleThumbnails\('ids' in action \? action\.ids : \[\]\)/)
})
