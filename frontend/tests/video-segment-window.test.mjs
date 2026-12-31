import { test, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { privateAssets } from '../src/lib/video-index'
import { indexedPlaylists, segmentName } from '../src/components/drive/video-playlist-index'
import { playlistLoader, safePlaylist } from '../src/components/drive/video-playlist-loader'
import { segmentReader, startupSegmentReader } from '../src/components/drive/video-segment-window'
import { fragmentLoader } from '../src/components/drive/video-fragment-loader'
import { storyboardCues } from '../src/components/drive/video-storyboard'

const revision = 'b'.repeat(64)
const tier = { height: 720, width: 1280, actualHeight: 720, bandwidth: 2000000, average: 1500000,
  codecs: 'avc1.4d401f,mp4a.40.2', durations: [4,4,4,4,1.2] }
const grid = { columns: 4, width: 160, height: 90, tileCount: 4, intervalMs: 5000, durationMs: 17200 }
const playback = { revision, variants: [tier], grid }
const base = 'https://drive.test/api/files/preview/cap/'
const master = base + 'master.m3u8'
const payload = 'verified bytes'
const digest = createHash('sha256').update(payload).digest('hex')
const grant = name => ({ name, bytes: payload.length, digest, ifMatch: '"strong"',
  url: 'https://s3.test/' + name + '?X-Amz-Signature=fixture&X-Amz-SignedHeaders=host%3Bif-match' })

function fixture(send) {
  const before = globalThis.fetch
  globalThis.fetch = send
  onTestFinished(() => { globalThis.fetch = before })
}

test('authorized numeric playback metadata produces local, flat playlists and exact storyboard grid', async () => {
  const index = privateAssets(new URL(base), { playback }).playback
  assert.deepEqual(index, playback)
  const playlists = indexedPlaylists(master, index)
  assert.equal(playlists.size, 2)
  for (const text of playlists.values()) assert.ok(safePlaylist(text))
  assert.match(playlists.get(master), /720p-playlist.m3u8/)
  const playlist = playlists.get(base + '720p-playlist.m3u8')
  assert.match(playlist, /#EXT-X-MAP:URI="720p-init.mp4"/)
  assert.match(playlist, /#EXTINF:1.2,\n720p-segment-0005.m4s\n#EXT-X-ENDLIST/)
  const text = storyboardCues(grid, 'blob:sheet')
  assert.match(text, /00:00:15.000 --> 00:00:17.200\nblob:sheet#xywh=480,0,160,90/)
  const Base = class { stats = { loading: {} }; load() { throw new Error('network requested') } }
  const loader = new (playlistLoader(Base, playlists))()
  const data = await new Promise(resolve => loader.load({ url: master }, {}, { onSuccess: resolve }))
  assert.equal(data.url, master)
  assert.equal(data.data, playlists.get(master))
})

test('invalid and public indices cannot generate playlists, cues or signed asset reads', () => {
  const publicBase = new URL('https://drive.test/api/public/files/share/preview/')
  assert.deepEqual(privateAssets(publicBase, { playback, posterGrant: grant('poster') }), {})
  assert.equal(indexedPlaylists(publicBase.href + 'master.m3u8', playback), undefined)
  for (const bad of [{ durations: [0] }, { codecs: 'avc1.123456\nsecret' }, { height: '720' }, { durations: [Infinity] }]) {
    const index = { ...playback, variants: [{ ...tier, ...bad }], grid: { ...grid, columns: 1 } }
    assert.deepEqual(privateAssets(new URL(base), { playback: index }).playback, { revision })
  }
})

test('init and contiguous fragments share one signed window, distant seek reauthorizes without credentials', async () => {
  const windows = []
  fixture(async (input, options) => {
    const url = new URL(input)
    assert.equal(options.credentials, 'omit')
    assert.equal(options.referrerPolicy, 'no-referrer')
    assert.equal(options.redirect, 'error')
    if (url.host === 's3.test') {
      assert.equal(options.headers.get('If-Match'), '"strong"')
      return new Response(payload)
    }
    windows.push(Number(url.pathname.split('/').at(-1)))
    const first = windows.at(-1)
    return Response.json({ revision, items: ['720p-init.mp4', ...[first, first+1, first+2].map(n => segmentName(720, n))].map(grant) })
  })
  const read = segmentReader(master, playback)
  const signal = new AbortController().signal
  const results = await Promise.all(['720p-init.mp4', segmentName(720, 1), segmentName(720, 3)].map(name => read(base + name, { signal })))
  assert.deepEqual(windows, [1])
  for (const result of results) assert.equal(new TextDecoder().decode(result), payload)
  await read(base + segmentName(720, 5), { signal })
  assert.equal(await read(base + segmentName(720, 6), { signal }), undefined)
  assert.equal(await read('https://s3.test/720p-init.mp4', { signal }), undefined)
  assert.deepEqual(windows, [1,5])
})

test('expired signed URL falls back to checked delivery but refuses bytes from a different revision', async () => {
  let corrupt = false
  fixture(async input => {
    const url = new URL(input)
    if (url.pathname.includes('/segments/')) return Response.json({ revision, items: [grant('720p-init.mp4')] })
    if (url.host === 's3.test') return new Response(null, { status: 403 })
    return new Response(corrupt ? 'invalid result' : payload)
  })
  const read = segmentReader(master, playback)
  const signal = new AbortController().signal
  assert.equal(new TextDecoder().decode(await read(base + '720p-init.mp4', { signal })), payload)
  corrupt = true
  await assert.rejects(read(base + '720p-init.mp4', { signal }), /verified media/)
})

test('aborting a fragment cancels its authorization and suppresses late player callbacks', async () => {
  let aborted = false
  fixture((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) })
  }))
  const Base = class { stats = { loading: {} }; destroy() {} }
  const loader = new (fragmentLoader(Base, segmentReader(master, playback)))()
  const events = []
  loader.load({ url: base + '720p-init.mp4', responseType: 'arraybuffer' }, { timeout: 2000 }, {
    onSuccess: () => events.push('loaded'), onError: () => events.push('error'), onAbort: () => events.push('aborted'),
  })
  loader.abort()
  loader.destroy()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(aborted)
  assert.deepEqual(events, ['aborted'])
})

function deferredStorage() {
  const windows = []
  const reads = new Map()
  let totalReads = 0
  fixture((input, { signal }) => {
    const url = new URL(input)
    if (url.host === 's3.test') {
      totalReads++
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        reads.set(url.pathname.slice(1), { signal, resolve })
      })
    }
    if (!url.pathname.includes('/segments/')) throw new Error('Unexpected checked redirect')
    const first = Number(url.pathname.split('/').at(-1))
    windows.push(first)
    const names = ['720p-init.mp4', ...[first, first + 1, first + 2].map(n => segmentName(720, n))]
    return Promise.resolve(Response.json({ revision, items: names.map(grant) }))
  })
  return { windows, reads, totalReads: () => totalReads }
}

const nextTask = () => new Promise(resolve => setImmediate(resolve))

test('after startup one verified successor overlaps demand, rolls across windows and cancels on seek and close', async () => {
  const { reads, windows, totalReads } = deferredStorage()
  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const signal = controller.signal
  const read = startupSegmentReader(master, { playback, height: 720, position: 0, signal })
  const get = n => read(base + segmentName(720, n), { signal })
  const request = n => reads.get(segmentName(720, n))
  const startup = Promise.all([read(base + '720p-init.mp4', { signal }), get(1)])
  await nextTask()
  for (const entry of reads.values()) entry.resolve(new Response(payload))
  await startup
  const second = get(2)
  await nextTask()
  assert.ok(request(2) && request(3))
  assert.equal(totalReads(), 4)
  request(2).resolve(new Response(payload))
  assert.equal(new TextDecoder().decode(await second), payload)
  const third = get(3)
  await nextTask()
  assert.deepEqual(windows, [1, 4])
  assert.equal(totalReads(), 5)
  request(3).resolve(new Response(payload))
  assert.equal(new TextDecoder().decode(await third), payload)
  const seek = get(1)
  assert.ok(request(4).signal.aborted)
  await nextTask()
  request(1).resolve(new Response(payload))
  await seek
  assert.equal(totalReads(), 7)
  controller.abort()
  assert.ok(request(2).signal.aborted)
})

test('lookahead never serves corrupt bytes from either signed storage or checked delivery', async () => {
  const corrupt = segmentName(720, 3)
  const hosts = []
  fixture(async input => {
    const url = new URL(input)
    if (url.pathname.includes('/segments/')) {
      const first = Number(url.pathname.split('/').at(-1))
      return Response.json({ revision, items: ['720p-init.mp4', ...[first, first + 1, first + 2].map(n => segmentName(720, n))].map(grant) })
    }
    if (!url.pathname.endsWith(corrupt)) return new Response(payload)
    hosts.push(url.host)
    return new Response('invalid result')
  })
  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const signal = controller.signal
  const read = startupSegmentReader(master, { playback, height: 720, position: 0, signal })
  await read(base + segmentName(720, 1), { signal })
  await read(base + segmentName(720, 2), { signal })
  assert.equal(hosts[0], 's3.test')
  await assert.rejects(read(base + corrupt, { signal }), /verified media/)
  assert.ok(hosts.includes('drive.test'))
})

test('warms only the selected resume segment and init before the player asks, then reuses both downloads', async () => {
  const { windows, reads, totalReads } = deferredStorage()
  const controller = new AbortController()
  const read = startupSegmentReader(master, { playback, height: 720, position: 8.5, signal: controller.signal })
  onTestFinished(() => controller.abort())
  await nextTask()
  const names = [segmentName(720, 3), '720p-init.mp4']
  assert.deepEqual(windows, [3])
  assert.deepEqual([...reads.keys()], names)
  const requests = names.map(name => read(base + name, { signal: controller.signal }))
  for (const request of reads.values()) request.resolve(new Response(payload))
  for (const body of await Promise.all(requests)) assert.equal(new TextDecoder().decode(body), payload)
  assert.equal(totalReads(), 2)
})

test('leaving the player cancels both speculative transfers without falling back to another request', async () => {
  const { reads, totalReads } = deferredStorage()
  const controller = new AbortController()
  startupSegmentReader(master, { playback, height: 720, position: -1, signal: controller.signal })
  await nextTask()
  assert.equal(totalReads(), 2)
  controller.abort()
  await nextTask()
  assert.ok([...reads.values()].every(request => request.signal.aborted))
  assert.equal(totalReads(), 2)
})


test('a demanded fragment taking more than five seconds completes without restarting via redirect', async () => {
  let directReads = 0
  const name = segmentName(720, 1)
  fixture(async (input, options) => {
    const url = new URL(input)
    if (url.pathname.includes('/segments/')) return Response.json({ revision, items: [grant(name)] })
    assert.equal(url.hostname, 's3.test', 'only the pinned GET is needed')
    directReads++
    const body = new ReadableStream({
      start(controller) {
        const timer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode(payload))
          controller.close()
        }, 5_200)
        options.signal.addEventListener('abort', () => {
          clearTimeout(timer)
          controller.error(options.signal.reason)
        }, { once: true })
      },
    })
    return new Response(body)
  })
  const read = segmentReader(master, playback)
  const result = await read(base + name, { signal: new AbortController().signal })
  assert.equal(new TextDecoder().decode(result), payload)
  assert.equal(directReads, 1)
}, 10_000)

test('only a demanded failed pinned read can use the checked redirect', async () => {
  const name = '720p-init.mp4'
  let checkedReads = 0
  fixture(async input => {
    const url = new URL(input)
    if (url.pathname.includes('/segments/')) return Response.json({ revision, items: [grant(name)] })
    if (url.hostname === 's3.test') return new Response(null, { status: 403 })
    checkedReads++
    return new Response(payload)
  })
  const controller = new AbortController()
  onTestFinished(() => controller.abort())
  const read = startupSegmentReader(master, { playback, height: 720, position: -1, signal: controller.signal })
  await nextTask()
  assert.equal(checkedReads, 0)
  const data = await read(base + name, { signal: controller.signal })
  assert.equal(new TextDecoder().decode(data), payload)
  assert.equal(checkedReads, 1)
})
