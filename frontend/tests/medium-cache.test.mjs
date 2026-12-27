import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { createServer } from 'vite'

test('data saver suppresses speculative medium work, but promotion starts the visible request', async () => {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const calls = []
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { connection: { saveData: true } } })
  globalThis.__mediumCalls = calls
  onTestFinished(() => {
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator)
    else delete globalThis.navigator
    delete globalThis.__mediumCalls
  })
  const vite = await createServer({ configFile: false, envFile: false,
    plugins: [{ name: 'medium-transport', enforce: 'pre',
      resolveId(id, importer) { if (id === './api' && importer?.endsWith('/medium-cache.ts')) return '\0medium-api' },
      load(id) { if (id === '\0medium-api') return `export function requestThumbnail(path, signal) {
        globalThis.__mediumCalls.push({ path, signal }); return new Promise(() => {})
      }` },
    }],
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  onTestFinished(() => vite.close())
  const { acquireMedium, clearMediumImages, mediumPath } = await vite.ssrLoadModule('/src/lib/medium-cache.ts')
  onTestFinished(clearMediumImages)
  const path = mediumPath({ id: 'a/b', thumbnailVersion: 'v&1' })
  assert.equal(path, '/files/a%2Fb/medium?v=v%261')
  const prefetch = acquireMedium(path, 'prefetch')
  assert.equal(calls.length, 0)
  const visible = acquireMedium(path, 'visible')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, path)
  prefetch.release()
  assert.equal(calls[0].signal.aborted, false)
  visible.release()
  assert.equal(calls[0].signal.aborted, true)
})
