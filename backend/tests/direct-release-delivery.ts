import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { PrismaClient } from '@prisma/client'
import { uploadForHls, verifyVideo } from './direct-release-video.js'

type Fixture = DeliveryFixture
export type DeliveryFixture = {
  accountId: string
  prisma: PrismaClient
  ownerId: string
  png: Buffer
  movie: Buffer
  outputs: Buffer[]
  base: string
  auth: string
  storage: string
  call: (path: string, body: unknown, method?: string) => Promise<any>
  runtime: string
  root: string
  controlDir: string
  controlEnv: NodeJS.ProcessEnv
  workers: string
  workerEnv: NodeJS.ProcessEnv
  children: ChildProcess[]
  token: string
}

async function stop(child: ChildProcess) {
  if (child.signalCode !== null || child.exitCode !== null) return
  const exited = once(child, 'exit')
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
  try { await exited } finally { clearTimeout(timer) }
}

async function signedTarget(response: Response, storage: string) {
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
  assert.equal(await response.text(), '')
  const url = new URL(response.headers.get('location')!)
  assert.equal(url.origin, storage)
  assert.ok(url.searchParams.has('X-Amz-Signature'))
  assert.equal(url.searchParams.get('response-cache-control'), 'private, no-store')
  return url
}

async function archive(fixture: Fixture, ids: string[]) {
  const { call, storage, root, png, movie, outputs } = fixture
  let state = await call('/files/batch-download', { fileIds: ids })
  const deadline = Date.now() + 30_000
  while (state.status !== 'ready' && Date.now() < deadline) {
    await delay(250)
    state = await call('/files/batch-download', { archiveId: state.archiveId })
  }
  assert.equal(state.status, 'ready')
  const url = new URL(state.url)
  assert.equal(url.origin, storage)
  assert.ok(url.searchParams.has('X-Amz-Signature'))
  const response = await fetch(url)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  const data = Buffer.from(await response.arrayBuffer())
  outputs.push(data)
  const file = join(root, 'verified.zip')
  await writeFile(file, data)
  execFileSync('unzip', ['-t', file])
  for (const [name, content] of [['healthy.png', png], ['healthy.mp4', movie]] as const) {
    assert.ok(execFileSync('unzip', ['-p', file, name], { maxBuffer: 16_777_216 }).equals(content))
  }
  console.log('Direct archive verified with both sources')
}

async function getRendition(fixture: Fixture, route: string, processes: ChildProcess[], expectedWidth?: number) {
  const deadline = Date.now() + 45_000
  for (;;) {
    for (const child of processes) assert.equal(child.exitCode, null, 'Worker exited ' + child.spawnargs[1])
    const response = await fetch(fixture.base + route, { redirect: 'manual', headers: { authorization: 'Bearer ' + fixture.auth } })
    if (response.status === 302) {
      const url = await signedTarget(response, fixture.storage)
      const data = await fetch(url)
      assert.equal(data.status, 200)
      assert.equal(data.headers.get('content-type'), 'image/webp')
      const bytes = Buffer.from(await data.arrayBuffer())
      fixture.outputs.push(bytes)
      const sharp = (await import('sharp')).default
      assert.equal((await sharp(bytes).metadata()).format, 'webp')
      assert.equal((await sharp(bytes).raw().toBuffer({ resolveWithObject: true })).info.width, expectedWidth ?? (route.endsWith('/medium') ? 1600 : 384))
      return url
    }
    assert.equal(response.status, 202, 'Rendition ' + route.split('/').at(-1) + ' HTTP ' + response.status)
    await response.body?.cancel()
    assert.ok(Date.now() < deadline, 'No signed rendition for ' + route.split('/').at(-1))
    await delay(300)
  }
}

async function waitForRepair(fixture: Fixture, name: string) {
  const { prisma, ownerId } = fixture
  const file = await prisma.file.findFirstOrThrow({ where: { userId: ownerId, name } })
  const where = { userId: ownerId, fileId: file.id, sourceSha256: file.contentSha256, status: 'READY', outcome: 'REPAIRED' }
  // WHY: Leave the coordinator running for at least one 60-second capacity deferral.
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline && !await prisma.mediaRecoveryJob.count({ where })) await delay(200)
  const repair = await prisma.mediaRecoveryJob.findFirst({ where })
  if (!repair) {
    const states = await prisma.mediaRecoveryJob.findMany({ where: { fileId: file.id, userId: ownerId },
      select: { status: true, stage: true, reasonCode: true, outcome: true, attempt: true } })
    assert.fail(`Missing verified repair for ${name} ${JSON.stringify(states)}`)
  }
  assert.ok(repair.artifactKey && repair.outputDigest)
  return { file, repair }
}

async function recoveredThumbnail(fixture: Fixture, { name, worker, width }: { name: string; worker: ChildProcess; width: number }) {
  const { prisma, ownerId } = fixture
  const { file, repair } = await waitForRepair(fixture, name)
  const { thumbnailVersion } = await import('../src/modules/media/version.js')
  const route = '/files/' + file.id + '/thumbnail?v=' + thumbnailVersion(file) + '.'
  const stale = await fetch(fixture.base + route + '0'.repeat(64),
    { redirect: 'manual', headers: { authorization: 'Bearer ' + fixture.auth } })
  assert.equal(stale.status, 409)
  assert.equal(stale.headers.get('location'), null)
  await stale.body?.cancel()
  const url = await getRendition(fixture, route + repair.artifactKey, [worker], width)
  const pin = `recovery:${repair.artifactKey}:${repair.outputDigest}`
  const job = await prisma.mediaJob.findFirstOrThrow({ where: { userId: ownerId, fileId: file.id, status: 'completed',
    sourceVersion: repair.sourceVersion, sourceEtag: pin } })
  assert.ok(job.outputKey && url.pathname.endsWith(job.outputKey))
}

async function verifyGalleryCovers({ call }: Fixture) {
  const gallery = await call('/gallery', undefined, 'GET')
  const repaired = gallery.files.find((file: { name: string }) => file.name === 'repairable.png')
  assert.equal(repaired?.presentation?.outcome, 'REPAIRED')
  const { album } = await call('/library/albums', { name: 'Recovery previews' })
  await call('/library/albums/' + album.id + '/files', { fileIds: [repaired.id], action: 'add' }, 'PATCH')
  const library = await call('/library/albums', undefined, 'GET')
  const cover = library.albums.find((item: { id: string }) => item.id === album.id)
  assert.equal(cover?.coverFileId, repaired.id)
  assert.equal(cover.coverThumbnailVersion, repaired.thumbnailVersion + '.' + repaired.presentation.version)
  const numbered = await call('/gallery?page=1&albumId=' + album.id, undefined, 'GET')
  assert.equal(numbered.files.length, 1)
  assert.deepEqual(numbered.files[0].presentation, repaired.presentation)
  const { items } = await call('/files/batch/thumbnails', { items: [{ id: repaired.id, version: cover.coverThumbnailVersion }] })
  assert.equal(items[0].state, 'ready')
  assert.equal(items[0].version, cover.coverThumbnailVersion)
  console.log('Verified Gallery, numbered album and batch authorization share the exact recovered thumbnail')
}

async function verifyRenditions(fixture: Fixture, route: string, videoId: string) {
  const { runtime, base, controlDir, controlEnv, token, workerEnv, workers, prisma, children, ownerId } = fixture
  const { tokenHash } = await import('../src/modules/workers/runtime.js')
  const mediaToken = randomUUID() + randomUUID()
  await prisma.registeredWorker.create({ data: { userId: ownerId, name: 'fixture-media', status: 'active',
    grants: [{ task: 'image.thumbnail' }, { task: 'video.thumbnail' }], credentialHash: tokenHash(mediaToken), maxConcurrency: 1 } })
  const thumbnail = spawn(runtime, ['src/scripts/media-worker.ts'], { cwd: join(workers, 'thumbnail'),
    env: { ...workerEnv, MEDIA_API_URL: base + '/worker/v2/media', MEDIA_WORKER_TOKEN: mediaToken,
      MEDIA_WORKER_IMAGE_SLOTS: '1', MEDIA_WORKER_VIDEO_SLOTS: '1' }, stdio: 'ignore' })
  children.push(thumbnail)
  const thumb = await getRendition(fixture, route + '/thumbnail', [thumbnail])
  assert.ok(thumb.pathname.includes('/.9drive-private/thumb/'))
  await recoveredThumbnail(fixture, { name: 'repairable.png', worker: thumbnail, width: 384 })
  await recoveredThumbnail(fixture, { name: 'repairable.mp4', worker: thumbnail, width: 64 })
  await stop(thumbnail)
  await verifyGalleryCovers(fixture)
  console.log('Direct thumbnails decoded from original, repaired PNG and repaired MP4')
  const processor = spawn(runtime, ['src/scripts/processing-worker.ts'], { cwd: join(workers, 'processing'),
    env: { ...workerEnv, WORKER_TASKS: 'image.rendition,video.rendition,video.frame', WORKER_URL: base + '/worker/v2/processing', WORKER_TOKEN: token }, stdio: 'ignore' })
  const dispatcher = spawn(runtime, ['src/modules/renditions/worker.ts', 'image'], { cwd: controlDir, env: controlEnv, stdio: 'ignore' })
  children.push(processor, dispatcher)
  const preview = await getRendition(fixture, route + '/medium', [processor, dispatcher])
  assert.ok(preview.pathname.includes('/.9drive-private/processing/'))
  await stop(dispatcher)
  const videoDispatcher = spawn(runtime, ['src/modules/renditions/worker.ts', 'video'], { cwd: controlDir, env: controlEnv, stdio: 'ignore' })
  children.push(videoDispatcher)
  await verifyVideo(fixture, { id: videoId, target: signedTarget })
  await Promise.all([stop(videoDispatcher), stop(processor)])
  const root = controlEnv.RENDITION_ROOT!
  const receipts = (await readdir(root, { recursive: true })).filter(name => /\.(?:webp|mp4|vtt|m3u8|m4s)$/.test(name))
  assert.ok(receipts.length > 0)
  for (const name of receipts) {
    const receipt = await readFile(join(root, name))
    assert.ok(receipt.length <= 4096)
    assert.ok(JSON.parse(receipt.toString('utf8')).key.startsWith('.9drive-private/processing/'))
  }
  console.log('Direct medium preview decoded with only JSON receipts on the host')
}

export async function verifyReleaseDelivery(fixture: Fixture) {
  const { call, base, auth, png, movie, storage, prisma, ownerId, children } = fixture
  const lookup = (name: string) => prisma.file.findFirstOrThrow({ where: { userId: ownerId, name } })
  const image = await lookup('healthy.png')
  const video = await lookup('healthy.mp4')
  const route = '/files/' + image.id
  const get = (path: string, authenticated = false) => fetch(base + path,
    { headers: authenticated ? { authorization: 'Bearer ' + auth } : {}, redirect: 'manual' })
  await stop(children.find(child => child.spawnargs[1] === 'src/scripts/compression-worker.ts')!)
  const preview = await call(route + '/preview-token', {})
  const original = await call(route + '/original-attachment-token', {})
  const share = new URL((await call(route + '/share', {})).url).pathname
  for (const [path, authRequired] of [[route + '/download', true], [preview.path, false], [original.path, false],
    [share + '/download', false], [share + '/preview', false]] as const) {
    const url = await signedTarget(await get(path, authRequired), storage)
    const downloaded = await fetch(url)
    assert.equal(downloaded.status, 200)
    assert.ok(Buffer.from(await downloaded.arrayBuffer()).equals(png))
  }
  const playback = await call('/files/' + video.id + '/preview-token', {})
  const direct = new URL(playback.directUrl)
  assert.equal(direct.origin, storage)
  assert.ok(direct.searchParams.has('X-Amz-Signature'))
  for (const url of [direct, await signedTarget(await get(playback.path), storage)]) {
    const response = await fetch(url, { headers: { range: 'bytes=1-9' } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), 'bytes 1-9/' + movie.length)
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(movie.subarray(1, 10)))
    const invalid = await fetch(url, { headers: { range: 'bytes=' + movie.length + '-' } })
    assert.equal(invalid.status, 416)
    await invalid.body?.cancel()
  }
  await call(route + '/share', {}, 'DELETE')
  for (const action of ['/download', '/preview']) {
    const denied = await get(share + action)
    assert.equal(denied.status, 404)
    assert.equal(denied.headers.get('location'), null)
    await denied.body?.cancel()
  }
  console.log('Original, preview, share, revocation and playback ranges verified')
  const videoId = await uploadForHls(fixture)
  await archive(fixture, [image.id, video.id])
  const deadline = Date.now() + 30_000
  while (!(await prisma.file.findUniqueOrThrow({ where: { id: videoId } })).contentSha256) {
    assert.ok(Date.now() < deadline, 'MPEG-4 verification timed out')
    await delay(250)
  }
  await Promise.all(['repairable.png', 'repairable.mp4'].map(name => waitForRepair(fixture, name)))
  await stop(children.find(child => child.spawnargs[1] === 'src/recovery-direct-worker.ts')!)
  await stop(children.find(child => child.spawnargs[1] === 'src/recovery-direct-coordinator.ts')!)
  await verifyRenditions(fixture, route, videoId)
}
