import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('video source is chosen once per open, so late HLS does not interrupt direct playback', async t => {
  process.env.NODE_ENV = 'development'
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://drive.test/' })
  for (const key of ['window', 'document', 'HTMLElement']) globalThis[key] = dom.window[key]
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const vite = await createServer({ configFile: false, envFile: false,
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { useInitialVideoSources } = await vite.ssrLoadModule('/src/lib/media-manifest.ts')
  let current
  function Probe({ url, manifest }) {
    current = useInitialVideoSources(url, manifest)
    return null
  }
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  t.after(async () => { await act(async () => root.unmount()); await vite.close(); dom.window.close() })
  await act(async () => root.render(createElement(Probe, { url: '/preview/a', manifest: { state: 'pending' } })))
  assert.equal(current.url, '/preview/a')
  assert.equal(current.hls, undefined)
  await act(async () => root.render(createElement(Probe, { url: '/preview/a', manifest: { state: 'ready', hls: '/hls/late' } })))
  assert.equal(current.hls, undefined)
  await act(async () => root.render(createElement(Probe, { url: '/preview/b', manifest: { state: 'ready', hls: '/hls/ready', remux: '/video.mp4' } })))
  assert.equal(current.hls, '/hls/ready')
  assert.equal(current.remux, '/video.mp4')
})
