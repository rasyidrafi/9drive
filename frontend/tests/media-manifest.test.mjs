import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { createServer } from 'vite'

let vite, pollMediaManifest, resolveMediaResource, mediaManifestUrl
beforeAll(async () => {
  vite = await createServer({ configFile: false, envFile: false,
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ pollMediaManifest, resolveMediaResource, mediaManifestUrl } = await vite.ssrLoadModule('/src/lib/media-manifest.ts'))
})
afterAll(() => vite?.close())

test('resolves derivatives below the capability URL and permits an explicit CDN URL', () => {
  const base = 'https://drive.test/api/public/files/share/preview'
  assert.equal(mediaManifestUrl(base), `${base}/media.json`)
  assert.equal(resolveMediaResource(base, 'hls/master.m3u8'), `${base}/hls/master.m3u8`)
  assert.equal(resolveMediaResource(base, 'https://cdn.test/p.webp?signature=abc'), 'https://cdn.test/p.webp?signature=abc')
  assert.equal(resolveMediaResource(base, 'javascript:alert(1)'), undefined)
  assert.equal(mediaManifestUrl(`${base}?sig=secret`), `${base}/media.json?sig=secret`)
})

test('pending manifests expose a poster while polling and preserve it on ready', async () => {
  const events = [], calls = [], delays = []
  const payloads = [
    { state: 'pending', poster: 'poster.webp' },
    { state: 'ready', image: 'preview.webp', hls: 'hls/master.m3u8', storyboard: 'frames.vtt' },
  ]
  await pollMediaManifest({
    previewUrl: 'https://drive.test/preview/t',
    signal: new AbortController().signal,
    onUpdate: result => events.push(result),
    async fetch(url, init) {
      assert.equal(this, undefined, 'the native browser fetch must not receive the request config as its receiver')
      calls.push({ url, init })
      return Response.json(payloads.shift())
    },
    wait: async ms => delays.push(ms),
  })
  assert.deepEqual(delays, [1000])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://drive.test/preview/t/media.json')
  assert.equal(calls[0].init.credentials, 'omit')
  assert.equal(calls[0].init.referrerPolicy, 'no-referrer')
  assert.equal(events[0].state, 'pending')
  assert.equal(events[1].state, 'ready')
  assert.equal(events[1].poster, 'https://drive.test/preview/t/poster.webp')
  assert.equal(events[1].image, 'https://drive.test/preview/t/preview.webp')
  assert.equal(events[1].hls, 'https://drive.test/preview/t/hls/master.m3u8')
})

test('pending is bounded and missing or malformed manifests fall back to the original', async () => {
  const events = []
  let calls = 0
  await pollMediaManifest({
    previewUrl: '/preview/t',
    signal: new AbortController().signal,
    onUpdate: result => events.push(result),
    attempts: 3, fetch: async () => { calls++; return Response.json({ state: 'pending' }) }, wait: async () => {},
  })
  assert.equal(calls, 3)
  assert.equal(events.at(-1).state, 'failed')
  for (const response of [new Response(null, { status: 404 }), Response.json({ state: 'unexpected' })]) {
    const result = []
    await pollMediaManifest({
      previewUrl: '/preview/t',
      signal: new AbortController().signal,
      onUpdate: value => result.push(value),
      fetch: async () => response,
    })
    assert.equal(result.at(-1).state, 'unavailable')
  }
})

test('abort and request timeout fence late completions and clear pending work', async () => {
  const controller = new AbortController(), events = []
  let requestSignal
  const pending = pollMediaManifest({
    previewUrl: '/preview/t',
    signal: controller.signal,
    onUpdate: value => events.push(value),
    fetch: async (_url, init) => { requestSignal = init.signal; return new Promise(() => {}) }, timeoutMs: 1000,
  })
  controller.abort()
  await pending
  assert.equal(requestSignal.aborted, true)
  assert.deepEqual(events, [])
  const timed = []
  await pollMediaManifest({
    previewUrl: '/preview/t',
    signal: new AbortController().signal,
    onUpdate: value => timed.push(value),
    fetch: async () => new Promise(() => {}), timeoutMs: 5,
  })
  assert.equal(timed.at(-1).state, 'unavailable')
})
