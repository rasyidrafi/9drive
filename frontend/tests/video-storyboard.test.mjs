import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { sha256 } from '../src/lib/browser-artifact'

test('storyboard traffic waits for video data, verifies sprites and cancels stale tracks', async () => {
  process.env.NODE_ENV = 'development'
  const dom = new JSDOM('<main></main>', { url: 'https://app.test/' })
  globalThis.window = dom.window
  globalThis.document = window.document
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const { act, createElement } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { useStoryboard } = await import('../src/components/drive/video-storyboard')
  const root = createRoot(document.querySelector('main'))
  const video = document.createElement('video')
  const nativeRef = { current: video }
  let state = video.HAVE_METADATA
  Object.defineProperty(video, 'readyState', { get: () => state })
  function Preview(props) {
    return useStoryboard({ nativeRef, url: '/preview/frames.vtt', ...props }) ?? null
  }
  const render = props => act(async () => root.render(createElement(Preview, props)))
  const event = name => act(async () => { video.dispatchEvent(new window.Event(name)) })
  const track = () => document.querySelector('main').textContent
  const sheet = Buffer.from('RIFF\x16\0\0\0WEBPVP8X\x0a\0\0\0' + '\0'.repeat(10))
  const spriteGrant = { url: 'https://storage.test/sheet?versionId=1&X-Amz-Signature=test', bytes: sheet.length, digest: await sha256(sheet) }
  const playback = { grid: { width: 1, height: 1, columns: 1, tileCount: 1, durationMs: 1000, intervalMs: 1000 } }
  const requests = []
  const originalFetch = globalThis.fetch
  const pending = Promise.withResolvers()
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), ...options })
    if (String(url) === spriteGrant.url) return new Response(sheet)
    return pending.promise
  }
  const cues = async () => (await originalFetch(track())).text()
  try {
    await render({ sourceKey: 'hls:a', playback, spriteGrant })
    await event('loadedmetadata')
    assert.equal(requests.length, 0)
    state = video.HAVE_CURRENT_DATA
    await event('loadeddata')
    await event('canplay')
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, spriteGrant.url)
    assert.match(await cues(), /blob:.*#xywh=0,0,1,1/)
    await render({ sourceKey: 'hls:a', playback, spriteGrant: { ...spriteGrant, digest: '0'.repeat(64) } })
    assert.match(await cues(), /https:\/\/app.test\/preview\/storyboard.webp#xywh=/)
    state = video.HAVE_METADATA
    await render({ sourceKey: 'mp4:b' })
    assert.equal(track(), '')
    assert.equal(requests.length, 2)
    state = video.HAVE_FUTURE_DATA
    await event('canplay')
    assert.equal(requests[2].url, 'https://app.test/preview/frames.vtt')
    state = video.HAVE_NOTHING
    await render({ sourceKey: 'mp4:c' })
    assert.ok(requests[2].signal.aborted)
    await act(async () => pending.resolve(new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nsheet.webp#xywh=0,0,1,1')))
    assert.equal(track(), '')
    globalThis.fetch = async () => new Response('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nsheet.webp#xywh=0,0,1,1')
    state = video.HAVE_CURRENT_DATA
    await event('loadeddata')
    assert.match(await cues(), /https:\/\/app.test\/preview\/sheet.webp#xywh=/)
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => root.unmount())
    dom.window.close()
  }
})
