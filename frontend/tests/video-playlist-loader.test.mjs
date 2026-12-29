import { test, expect } from 'bun:test'
import { playlistLoader, safePlaylist } from '../src/components/drive/video-playlist-loader'
import { rewriteStoryboard } from '../src/components/drive/video-storyboard'

test('playlist loader retains authorized URL after redirect and rejects external resources', () => {
  class Base {
    load(context, config, callbacks) { this.callbacks = callbacks }
  }
  const loader = new (playlistLoader(Base))()
  const context = { url: 'https://app.test/api/share/cap/hls/master.m3u8' }
  let result, error
  loader.load(context, {}, { onSuccess: response => { result = response }, onError: value => { error = value } })
  loader.callbacks.onSuccess({ url: 'https://s3.test/signed-key', data: '#EXTM3U\n480p-playlist.m3u8' }, {}, context, {})
  expect(result.url).toBe(context.url)
  loader.callbacks.onSuccess({ url: 'https://s3.test/signed-key', data: '#EXTM3U\nhttps://evil.test/file' }, {}, context, {})
  expect(error.text).toBe('Unsafe playlist')
  expect(safePlaylist('#EXTM3U\n#EXT-X-MAP:URI="480p-init.mp4"\n480p-segment-0001.m4s')).toBe(true)
  expect(safePlaylist('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.test"')).toBe(false)
  expect(safePlaylist('#EXTM3U\n../secret')).toBe(false)
})

test('storyboard cues use the authorized API base and reject unsafe references', () => {
  const base = 'https://app.test/api/share/cap/storyboard.vtt'
  expect(rewriteStoryboard('WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nstoryboard.webp#xywh=0,0,1,1', base))
    .toContain('https://app.test/api/share/cap/storyboard.webp#xywh=0,0,1,1')
  expect(() => rewriteStoryboard('WEBVTT\nhttps://evil.test/a.webp#xywh=0,0,1,1', base)).toThrow()
})
