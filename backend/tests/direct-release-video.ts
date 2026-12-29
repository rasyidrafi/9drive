import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { DeliveryFixture } from './direct-release-delivery.js'

export async function uploadForHls({ call, root, storage, outputs, accountId }: DeliveryFixture) {
  const input = join(root, 'mpeg4.mp4')
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=12',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo', '-t', '18', '-c:v', 'mpeg4', '-q:v', '3', '-threads', '1', '-c:a', 'aac', input])
  const bytes = await readFile(input)
  outputs.push(bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const { sessionId } = await call('/uploads/resumable/init', { fileName: 'mpeg4.mp4', mimeType: 'video/mp4',
    sizeBytes: String(bytes.length), sha256, allowDuplicate: true, targetAccountId: accountId })
  const part = { offset: 0, bytes: bytes.length, sha256 }
  const ticket = await call('/uploads/resumable/part/' + sessionId, part)
  assert.equal(new URL(ticket.url).origin, storage)
  const upload = await fetch(ticket.url, { method: 'PUT', headers: ticket.headers, body: new Uint8Array(bytes) })
  assert.equal(upload.status, 200)
  await upload.body?.cancel()
  assert.equal((await call('/uploads/resumable/ack/' + sessionId, part)).status, 'completed')
  return String(sessionId)
}

async function waitManifest(path: string, manual = false) {
  const deadline = Date.now() + 60_000
  for (;;) {
    const read = () => fetch(path + '/media.json', { redirect: 'manual' })
    let response = await read()
    if (manual && response.status === 409) {
      assert.equal(((await response.json()) as { code: string }).code, 'THUMBNAIL_VERSION_STALE')
      response = await read()
    }
    assert.equal(response.status, 200)
    const body = await response.json() as { state: string; hls?: string; poster?: string; storyboard?: string; playback?: { revision: string; variants: { durations: number[] }[]; grid: { tileCount: number } }; posterGrant?: { revision: string }; spriteGrant?: { digest: string } }
    if (body.state === 'ready' && (!manual || body.poster?.startsWith('manual-poster-'))) return body
    assert.notEqual(body.state, 'failed', 'Video dispatch failed')
    assert.ok(Date.now() < deadline, (manual ? 'Manual frame' : 'Video') + ' in state ' + body.state)
    await delay(400)
  }
}

function resources(text: string) {
  assert.match(text, /^#EXTM3U/)
  assert.ok(!text.includes('https://') && !text.includes('X-Amz-'))
  return text.split(/\r?\n/).filter(line => line && !line.startsWith('#'))
}

export async function verifyVideo(fixture: DeliveryFixture, options: {
  id: string; target: (response: Response, storage: string) => Promise<URL>
}) {
  const { base, call, outputs, storage } = fixture
  const route = '/files/' + options.id
  const path = base + (await call(route + '/preview-token', {})).path
  const video = await waitManifest(path)
  const artifact = async (name: string) => {
    assert.match(name, /^[a-z0-9-]+\.(?:m3u8|webp|mp4|m4s|vtt)$/)
    const ticket = await options.target(await fetch(path + '/' + name, { redirect: 'manual' }), storage)
    assert.ok(ticket.pathname.includes('/.9drive-private/processing/'))
    const response = await fetch(ticket, { redirect: 'error' })
    assert.equal(response.status, 200)
    const data = Buffer.from(await response.arrayBuffer())
    assert.ok(data.length > 0)
    outputs.push(data)
    return data
  }
  const sharp = (await import('sharp')).default
  assert.ok(video.hls, 'Missing HLS master playlist')
  assert.ok(video.playback)
  assert.equal(video.playback.variants.length, 1)
  assert.equal(video.playback.variants[0].durations.length, 5)
  assert.equal(video.playback.grid.tileCount, 4)
  assert.ok(video.posterGrant && video.spriteGrant)
  assert.ok(video.poster, 'Missing video poster')
  assert.ok(video.storyboard, 'Missing video storyboard')
  assert.equal((await sharp(await artifact(video.poster)).metadata()).format, 'webp')
  const storyboard = await artifact(video.storyboard)
  assert.match(storyboard.toString(), /^WEBVTT/)
  assert.equal((await sharp(await artifact('storyboard.webp')).metadata()).format, 'webp')
  const variants = resources((await artifact(video.hls)).toString())
  assert.equal(variants.length, 1)
  const playlist = (await artifact(variants[0])).toString()
  const init = /^#EXT-X-MAP:URI="([^"]+)"$/m.exec(playlist)
  assert.ok(init)
  const fragments = [await artifact(init[1])]
  for (const segment of resources(playlist)) fragments.push(await artifact(segment))
  assert.ok(fragments.length >= 4)
  const output = join(fixture.root, 'assembled.mp4')
  await writeFile(output, Buffer.concat(fragments))
  const types = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', output], { encoding: 'utf8' })
  assert.ok(types.includes('audio') && types.includes('video'))
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-threads', '1', '-i', output, '-threads', '1', '-f', 'null', '-'])
  await call(route + '/thumbnail-settings', { x: 0.5, y: 0.5, timestampMs: 2000 }, 'PUT')
  const manual = await waitManifest(path, true)
  assert.ok(manual.poster)
  assert.ok(manual.posterGrant)
  assert.notEqual(manual.posterGrant.revision, video.posterGrant.revision)
  assert.equal((await sharp(await artifact(manual.poster)).metadata()).format, 'webp')
  assert.equal((await fetch(path + '/' + video.poster, { redirect: 'manual' })).status, 404)
  console.log('Verified direct HLS audio and video, storyboard and selected poster')
}
