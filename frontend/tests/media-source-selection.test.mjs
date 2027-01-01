import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

async function setup() {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://drive.test/' })
  for (const key of ['window', 'document', 'HTMLElement']) globalThis[key] = dom.window[key]
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const vite = await createServer({ configFile: false, envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  const { useVideoManifest } = await vite.ssrLoadModule('/src/lib/media-manifest.ts')
  const { selectSource } = await vite.ssrLoadModule('/src/components/drive/video-player-utils.ts')
  const previousFetch = globalThis.fetch
  const root = createRoot(document.body.appendChild(document.createElement('div')))
  onTestFinished(async () => {
    globalThis.fetch = previousFetch
    await act(async () => root.unmount())
    await vite.close()
    dom.window.close()
  })
  return { act, createElement, root, useVideoManifest, selectSource }
}

const flush = async act => {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

test('video manifest exposes only approved capped renditions and blocks unpublished sources', async () => {
  const { act, createElement, root, useVideoManifest, selectSource } = await setup()
  const calls = []
  let releaseManifest
  const manifest = new Promise(resolve => { releaseManifest = resolve })
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), credentials: init?.credentials, referrerPolicy: init?.referrerPolicy })
    await manifest
    return Response.json({
      state: 'ready',
      hls: 'hls/master.m3u8',
      remux: 'media/remux.mp4',
      poster: 'poster.webp',
      qualities: [720, 1080, 2160, '720', 720],
      safeOriginal: 'true',
    })
  }
  let current
  function Probe({ previewUrl }) {
    current = useVideoManifest(previewUrl)
    return null
  }
  await act(async () => root.render(createElement(Probe, { previewUrl: '/preview/capability' })))
  assert.equal(current.manifest.state, 'loading')
  await act(async () => { releaseManifest(); await manifest })
  await flush(act)
  assert.equal(current.manifest.state, 'ready')
  assert.equal(current.manifest.hls, 'https://drive.test/preview/capability/hls/master.m3u8')
  assert.equal(current.manifest.remux, 'https://drive.test/preview/capability/media/remux.mp4')
  assert.deepEqual(current.manifest.qualities, [720, 1080])
  assert.equal(current.manifest.safeOriginal, undefined)
  assert.deepEqual(calls, [{
    url: 'https://drive.test/preview/capability/media.json',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  }])

  const source = (manifestState, choice = 'preview') => selectSource({
    choice,
    hlsUrl: current.manifest.hls,
    remuxUrl: current.manifest.remux,
    directSource: 'https://s3.test/signed',
    noDirect: false,
    safeOriginal: current.manifest.safeOriginal === true,
    manifestState,
    base: '/preview/capability',
  })
  assert.deepEqual(source('pending'), { kind: 'proxy', currentUrl: '/preview/capability', pinned: false, blocked: true, showDrive: false })
  assert.deepEqual(source('failed'), { kind: 'proxy', currentUrl: '/preview/capability', pinned: false, blocked: true, showDrive: false })
  assert.deepEqual(source('ready'), {
    kind: 'hls', currentUrl: 'https://drive.test/preview/capability/hls/master.m3u8', pinned: true, blocked: false, showDrive: false,
  })
  assert.deepEqual(source('ready', 'original'), {
    kind: 'direct', currentUrl: 'https://s3.test/signed', pinned: false, blocked: false, showDrive: false,
  })
})

test('video manifest retry replaces an unavailable result with an approved rendition', async () => {
  const { act, createElement, root, useVideoManifest } = await setup()
  let requests = 0
  globalThis.fetch = async () => {
    requests++
    if (requests === 1) return new Response(null, { status: 404 })
    return Response.json({ state: 'ready', hls: 'hls/master.m3u8', qualities: [720, 2160] })
  }
  let current
  function Probe({ previewUrl }) {
    current = useVideoManifest(previewUrl)
    return null
  }
  await act(async () => root.render(createElement(Probe, { previewUrl: '/preview/retry' })))
  await flush(act)
  assert.equal(requests, 1)
  assert.equal(current.manifest.state, 'unavailable')
  await act(async () => current.retry())
  await flush(act)
  assert.equal(requests, 2)
  assert.equal(current.manifest.state, 'ready')
  assert.deepEqual(current.manifest.qualities, [720])
})
