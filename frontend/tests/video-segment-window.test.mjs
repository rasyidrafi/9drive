import { test, onTestFinished } from 'bun:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { privateAssets } from '../src/lib/video-index'
import { indexedPlaylists, segmentName } from '../src/components/drive/video-playlist-index'
import { playlistLoader, safePlaylist } from '../src/components/drive/video-playlist-loader'
import { segmentReader } from '../src/components/drive/video-segment-window'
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
  const results = await Promise.all(['720p-init.mp4', segmentName(720, 1), segmentName(720, 3)].map(name => read(base + name, signal)))
  assert.deepEqual(windows, [1])
  for (const result of results) assert.equal(new TextDecoder().decode(result), payload)
  await read(base + segmentName(720, 5), signal)
  assert.equal(await read(base + segmentName(720, 6), signal), undefined)
  assert.equal(await read('https://s3.test/720p-init.mp4', signal), undefined)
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
  assert.equal(new TextDecoder().decode(await read(base + '720p-init.mp4', signal)), payload)
  corrupt = true
  await assert.rejects(read(base + '720p-init.mp4', signal), /verified media/)
})

test('aborting a fragment cancels its authorization and suppresses late player callbacks', async () => {
  let aborted = false
  fixture((_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason) })
  }))
  const Base = class { stats = { loading: {} }; destroy() {} }
  const loader = new (fragmentLoader(Base, { url: master, playback }))()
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
