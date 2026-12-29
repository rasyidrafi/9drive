import { afterEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ConnectedAccount, File, PrismaClient } from '@prisma/client'
import sharp from 'sharp'
import { runImageBackfillBatch } from '../src/modules/renditions/backfill.js'
import { cleanupRenditions, refreshPlaybackPin, retainRendition } from '../src/modules/renditions/cleanup.js'
import { artifactDirectory, enqueueRendition, ensureRoot, jobDirectory, loadJob, readManifest, renditionVersion, requestRendition, writeJsonAtomic } from '../src/modules/renditions/queue.js'
import { nextRenditionJob, processRenditionJob, recoverRunningJobs, type WorkerDependencies } from '../src/modules/renditions/worker.js'

const env = { ...process.env }
const roots: string[] = []
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith('RENDITION_')) delete process.env[key]
  for (const [key, value] of Object.entries(env)) if (key.startsWith('RENDITION_')) process.env[key] = value
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'renditions-test-'))
  roots.push(root)
  process.env.RENDITION_ROOT = root
  return root
}

function file(id = 'file-1', overrides: Partial<File> = {}): File {
  return {
    id, userId: 'owner', connectedAccountId: 'account', provider: 's3', providerFileId: `key-${id}`,
    mimeType: 'image/jpeg', sizeBytes: 3n, checksum: 'checksum', status: 'active', deletedAt: null,
    name: 'private.jpg', folderId: null, starred: false, capturedAt: null, galleryAt: new Date(),
    mediaIndexedAt: null, uploadedAt: null, aiAutomationProcessedAt: null, compressedVersion: null,
    createdAt: new Date(), updatedAt: new Date(), ...overrides,
  } as File
}

function account(): ConnectedAccount {
  return { id: 'account', userId: 'owner', status: 'connected' } as ConnectedAccount
}

function dependencies(source: File, overrides: Partial<WorkerDependencies> = {}): WorkerDependencies {
  return {
    loadFile: async () => ({ ...source, connectedAccount: account() }),
    stageSource: async (_file, { destination }) => { await writeFile(destination, 'abc') },
    dispatch: async ({ task, outputDir }) => {
      const name = task === 'image.rendition' ? 'preview.webp' : 'poster.webp'
      await writeFile(path.join(outputDir, name), await sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).webp().toBuffer())
      return task === 'image.rendition' ? { state: 'ready', image: name } : { state: 'original', poster: name }
    },
    ...overrides,
  }
}

async function processNext(root: string, source: File, deps = dependencies(source)) {
  const kind = source.mimeType.startsWith('image/') ? 'image' : 'video'
  const job = await nextRenditionJob(root, kind)
  assert.ok(job)
  assert.equal(await processRenditionJob(job, { root, deps, shutdown: new AbortController().signal }), true)
}

test('disabled mode is safe and identity follows source content, not names', async () => {
  delete process.env.RENDITION_ROOT
  const original = file()
  assert.deepEqual(await requestRendition(original), { state: 'original' })
  assert.equal(renditionVersion(original), renditionVersion({ ...original, name: 'renamed', starred: true }))
  assert.notEqual(renditionVersion(original), renditionVersion({ ...original, checksum: 'new' }))
  assert.notEqual(renditionVersion(original), renditionVersion({ ...original, userId: 'another-owner' }))
  const video = { ...original, mimeType: 'video/mp4' }
  const before = renditionVersion(video)
  const oldTiers = process.env.RENDITION_TIERS
  const oldStoryboard = process.env.RENDITION_STORYBOARD
  try {
    process.env.RENDITION_TIERS = '360,540'
    process.env.RENDITION_STORYBOARD = 'true'
    assert.equal(renditionVersion(video), before, 'encoding settings never invalidate a published artifact')
  } finally {
    if (oldTiers === undefined) delete process.env.RENDITION_TIERS
    else process.env.RENDITION_TIERS = oldTiers
    if (oldStoryboard === undefined) delete process.env.RENDITION_STORYBOARD
    else process.env.RENDITION_STORYBOARD = oldStoryboard
  }
})

test('an already-published video rendition stays ready after encoding settings change', async () => {
  const root = await tempRoot()
  const source = file('published-video', { mimeType: 'video/mp4' })
  assert.equal((await requestRendition(source)).state, 'pending')
  await processNext(root, source)
  const ready = await requestRendition(source)
  assert.equal(ready.state, 'ready')
  assert.equal(ready.poster, 'poster.webp')
  process.env.RENDITION_TIERS = '360,540'
  process.env.RENDITION_STORYBOARD = 'true'
  assert.deepEqual(await requestRendition(source), ready)
  assert.equal(await nextRenditionJob(root, 'video'), undefined)
})

test('an account over quota does not evict another account or an active playback pin', async () => {
  const root = await tempRoot()
  const first = file('one'), second = file('two'), other = file('other', { connectedAccountId: 'other' })
  for (const source of [first, second, other]) {
    await requestRendition(source)
    await processNext(root, source, dependencies(source, {
      loadFile: async () => ({ ...source, connectedAccount: { ...account(), id: source.connectedAccountId } }),
    }))
  }
  const entry = await readManifest(artifactDirectory(first), renditionVersion(first))
  assert.ok(entry)
  process.env.RENDITION_ACCOUNT_MAX_BYTES = String(entry.bytes)
  process.env.RENDITION_EVICTION_GRACE_MS = '0'
  await refreshPlaybackPin(first)
  await cleanupRenditions(root, 'image')
  assert.ok(await readManifest(artifactDirectory(first), renditionVersion(first)))
  assert.ok(await readManifest(artifactDirectory(other), renditionVersion(other)))
  assert.equal(await readManifest(artifactDirectory(second), renditionVersion(second)), undefined)
})

test('never queues sources larger than the configured staging limit', async () => {
  await tempRoot()
  process.env.RENDITION_VIDEO_MAX_INPUT_BYTES = String(10 * 1024 ** 3)
  process.env.RENDITION_IMAGE_MAX_INPUT_BYTES = String(256 * 1024 ** 2)
  assert.equal((await requestRendition(file('large', { mimeType: 'video/mp4', sizeBytes: 10n * 1024n ** 3n + 1n }))).state, 'original')
  assert.equal((await requestRendition(file('within-limit', { mimeType: 'video/mp4', sizeBytes: 3n * 1024n ** 3n }))).state, 'pending')
  assert.equal((await requestRendition(file('large-image', { sizeBytes: 64n * 1024n ** 2n + 1n }))).state, 'original')
  assert.equal((await requestRendition(file('empty', { sizeBytes: 0n }))).state, 'original')
})

test('concurrent misses deduplicate across a durable bounded queue; interactive requests promote backfill', async () => {
  const root = await tempRoot()
  process.env.RENDITION_MAX_JOBS = '4'
  const one = file('1')
  const results = await Promise.all(Array.from({ length: 30 }, () => enqueueRendition(one, true)))
  assert.ok(results.every(result => result.state === 'pending'))
  assert.equal((await readdir(path.join(root, 'jobs/image'))).length, 1)
  assert.equal((await readdir(path.join(root, 'slots'))).length, 1)
  assert.equal((await enqueueRendition(file('2'), true)).state, 'original')
  for (const id of ['2', '3', '4']) assert.equal((await requestRendition(file(id))).state, 'pending')
  assert.equal((await requestRendition(file('5'))).state, 'original')
  const foreground = await nextRenditionJob(root, 'image')
  assert.ok(foreground)
  assert.notEqual(foreground.fileId, '1')
  const oneDir = jobDirectory(root, { kind: 'image', version: renditionVersion(one) })
  const oldJob = await loadJob(oneDir)
  assert.ok(oldJob)
  oldJob.createdAt -= 1000
  await writeJsonAtomic(path.join(oneDir, 'job.json'), oldJob)
  await requestRendition(one)
  assert.equal((await nextRenditionJob(root, 'image'))?.fileId, '1')
})

test('old background renditions eventually get a turn ahead of foreground work', async () => {
  const root = await tempRoot()
  process.env.RENDITION_MAX_JOBS = '4'
  const background = file('background')
  await enqueueRendition(background, true)
  await requestRendition(file('foreground'))
  assert.equal((await nextRenditionJob(root, 'image'))?.fileId, 'foreground')
  const dir = jobDirectory(root, { kind: 'image', version: renditionVersion(background) })
  const oldJob = await loadJob(dir)
  assert.ok(oldJob)
  oldJob.createdAt -= 5 * 60_000
  await writeJsonAtomic(path.join(dir, 'job.json'), oldJob)
  assert.equal((await nextRenditionJob(root, 'image'))?.fileId, 'background')
})

test('worker publishes relative paths atomically and keeps poster when video uses the original', async () => {
  const root = await tempRoot()
  const image = file()
  assert.equal((await requestRendition(image)).state, 'pending')
  await processNext(root, image)
  assert.deepEqual(await requestRendition(image), { state: 'ready', image: 'preview.webp', poster: undefined, storyboard: undefined, hls: undefined, remux: undefined })
  assert.equal((await sharp(await readFile(path.join(artifactDirectory(image), 'preview.webp'))).metadata()).format, 'webp')
  assert.equal((await readdir(path.join(root, 'slots'))).length, 0)
  const video = file('video', { mimeType: 'video/mp4' })
  await requestRendition(video)
  await processNext(root, video)
  const result = await requestRendition(video)
  assert.equal(result.state, 'ready')
  assert.equal(result.poster, 'poster.webp')
})

test('non-S3 video stages the full source before dispatch', async () => {
  const root = await tempRoot()
  const source = file('video-full', { provider: 'google_drive', mimeType: 'video/mp4', sizeBytes: 2_097_153n })
  const staged: Array<bigint | undefined> = []
  const deps = dependencies(source, {
    stageSource: async (_file, { destination, prefixBytes }) => {
      staged.push(prefixBytes)
      await writeFile(destination, Buffer.alloc(Number(source.sizeBytes)))
    },
  })
  await requestRendition(source)
  await processNext(root, source, deps)
  assert.deepEqual(staged, [undefined])
  assert.equal((await requestRendition(source)).state, 'ready')
})

test('replacement and deletion during work cannot publish stale outputs', async () => {
  const root = await tempRoot()
  for (const [id, change] of [['replace', { checksum: 'new' }], ['delete', { deletedAt: new Date() }]] as const) {
    const original = file(id)
    await requestRendition(original)
    let reads = 0
    const deps = dependencies(original, { loadFile: async () => ({ ...original, ...(++reads === 1 ? {} : change), connectedAccount: account() }) })
    await processNext(root, original, deps)
    assert.equal(await readManifest(artifactDirectory(original), renditionVersion(original)), undefined)
    assert.equal(await loadJob(jobDirectory(root, { kind: 'image', version: renditionVersion(original) })), undefined)
  }
})

test('a worker that loses its lock during the source recheck leaves the recovered job intact', async () => {
  const root = await tempRoot()
  const source = file()
  await requestRendition(source)
  const dir = jobDirectory(root, { kind: 'image', version: renditionVersion(source) })
  let ownsLock = true
  let reads = 0
  const deps = dependencies(source, {
    ownsLock: async () => ownsLock,
    loadFile: async () => {
      if (++reads === 1) return { ...source, connectedAccount: account() }
      ownsLock = false
      await recoverRunningJobs(root, { kind: 'image', owns: async () => true })
      return null
    },
  })
  await processNext(root, source, deps)
  assert.equal(reads, 2)
  assert.equal((await loadJob(dir))?.status, 'queued')
  assert.equal((await readdir(path.join(root, 'slots'))).length, 1)
  assert.equal(await readManifest(artifactDirectory(source), renditionVersion(source)), undefined)
})

test('a worker that loses its lock cannot publish and its job is recoverable', async () => {
  const root = await tempRoot()
  const source = file()
  await requestRendition(source)
  let checks = 0
  const deps = dependencies(source, { ownsLock: async () => ++checks === 1 })
  await processNext(root, source, deps)
  assert.equal(await readManifest(artifactDirectory(source), renditionVersion(source)), undefined)
  const dir = jobDirectory(root, { kind: 'image', version: renditionVersion(source) })
  assert.equal((await loadJob(dir))?.status, 'running')
  await recoverRunningJobs(root, { kind: 'image' })
  assert.equal((await loadJob(dir))?.status, 'queued')
  await processNext(root, source)
  assert.equal(await loadJob(dir), undefined)
  assert.equal((await readdir(path.join(root, 'slots'))).length, 0)
  assert.equal((await requestRendition(source)).state, 'ready')
})

test('failures retry with a bound, release capacity, and recover abandoned running jobs', async () => {
  const root = await tempRoot()
  process.env.RENDITION_MAX_ATTEMPTS = '2'
  const source = file('relay', { provider: 'google_drive' })
  await requestRendition(source)
  const fail = dependencies(source, { stageSource: async () => { throw new Error('private provider message') } })
  await processNext(root, source, fail)
  const dir = jobDirectory(root, { kind: 'image', version: renditionVersion(source) })
  let job = await loadJob(dir)
  assert.equal(job?.status, 'queued')
  assert.equal(job?.attempts, 1)
  assert.ok(job)
  job.status = 'running'
  await writeJsonAtomic(path.join(dir, 'job.json'), job)
  await recoverRunningJobs(root, { kind: 'image' })
  assert.equal((await loadJob(dir))?.status, 'queued')
  await processNext(root, source, fail)
  job = await loadJob(dir)
  assert.equal(job?.status, 'failed')
  assert.equal(job?.attempts, 2)
  assert.equal((await requestRendition(source)).state, 'failed')
  assert.equal((await readdir(path.join(root, 'slots'))).length, 0)
  assert.doesNotMatch(await readFile(path.join(dir, 'job.json'), 'utf8'), /private provider message/)
})

test('deadline aborts cooperative staging and cannot publish', async () => {
  const root = await tempRoot()
  process.env.RENDITION_IMAGE_TIMEOUT_MS = '100'
  process.env.RENDITION_MAX_ATTEMPTS = '1'
  const source = file('relay', { provider: 'google_drive' })
  await requestRendition(source)
  let aborted = false
  const deps = dependencies(source, { stageSource: async (_file, { signal }) => new Promise<void>((_resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(new Error('cancelled')) }, { once: true })
  }) })
  await processNext(root, source, deps)
  assert.equal(aborted, true)
  assert.equal((await requestRendition(source)).state, 'failed')
  assert.equal(await readManifest(artifactDirectory(source), renditionVersion(source)), undefined)
})

test('cleanup honors quota, recent use, renewable filesystem pins, and stale reservations', async () => {
  const root = await tempRoot()
  process.env.RENDITION_CACHE_MAX_BYTES = '1'
  process.env.RENDITION_CACHE_MAX_AGE_MS = '0'
  process.env.RENDITION_EVICTION_GRACE_MS = '0'
  process.env.RENDITION_ORPHAN_MS = '60000'
  const first = file('first'), second = file('second')
  for (const source of [first, second]) { await requestRendition(source); await processNext(root, source) }
  const pin = await retainRendition(first)
  assert.ok(pin)
  const old = new Date(Date.now() - 120_000)
  await utimes(artifactDirectory(first), old, old)
  await utimes(artifactDirectory(second), old, old)
  const staleSlot = path.join(root, 'slots', '17')
  await writeFile(staleSlot, JSON.stringify({ kind: 'image', version: 'a'.repeat(64), token: 'abandoned' }))
  await utimes(staleSlot, old, old)
  await cleanupRenditions(root, 'image')
  assert.ok(await readManifest(artifactDirectory(first), renditionVersion(first)))
  assert.equal(await readManifest(artifactDirectory(second), renditionVersion(second)), undefined)
  await assert.rejects(stat(staleSlot))
  assert.equal(await pin.renew(), true)
  await pin.release()
  assert.equal(await pin.renew(), false)
  await cleanupRenditions(root, 'image')
  assert.equal(await readManifest(artifactDirectory(first), renditionVersion(first)), undefined)
})

test('malicious or missing artifact targets are not returned as ready', async () => {
  const root = await tempRoot()
  const source = file()
  await ensureRoot(root)
  const artifact = artifactDirectory(source)
  await mkdir(artifact)
  await symlink('/etc/passwd', path.join(artifact, 'preview.webp'))
  await writeJsonAtomic(path.join(artifact, '.manifest.json'), { version: renditionVersion(source), state: 'ready', image: 'preview.webp', bytes: 10, publishedAt: Date.now() })
  assert.equal(await readManifest(artifact, renditionVersion(source)), undefined)
  assert.equal((await requestRendition(source)).state, 'pending')
})

test('backfill checkpoints and waits for reserved capacity rather than skipping', async () => {
  const root = await tempRoot()
  await ensureRoot(root)
  process.env.RENDITION_IMAGE_BACKFILL = 'true'
  process.env.RENDITION_MAX_JOBS = '4'
  process.env.RENDITION_BACKFILL_BATCH = '2'
  const files = [file('1'), file('2')]
  const cursors: (string | undefined)[] = []
  const mock = { file: { findMany: async ({ where }: { where: { id?: { gt: string } } }) => {
    cursors.push(where.id?.gt)
    return files.filter(file => file.id > (where.id?.gt ?? ''))
  } } } as unknown as PrismaClient
  const checkpoint = path.join(root, 'image-backfill.json')
  await runImageBackfillBatch(root, mock)
  assert.deepEqual(JSON.parse(await readFile(checkpoint, 'utf8')), { cursor: '1', nextScanAt: 0 })
  assert.equal((await readdir(path.join(root, 'jobs/image'))).length, 1)
  await processNext(root, files[0])
  await runImageBackfillBatch(root, mock)
  assert.equal((await nextRenditionJob(root, 'image'))?.fileId, '2')
  const saved = JSON.parse(await readFile(checkpoint, 'utf8'))
  assert.equal(saved.cursor, null)
  assert.ok(saved.nextScanAt > Date.now())
  await runImageBackfillBatch(root, mock)
  assert.deepEqual(cursors, [undefined, '1'])
})


test('recovery restriction arriving during staging or rendering prevents dispatch or publication', async () => {
  const { prisma } = await import('../src/config/prisma.js')
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  const findJob = prisma.mediaRecoveryJob.findFirst
  process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
  let restricted = false
  prisma.mediaRecoveryJob.findFirst = (async () => restricted
    ? { sourceSha256: 'digest', file: { contentSha256: 'digest' } } : null) as typeof findJob
  try {
    for (const phase of ['stage', 'render'] as const) {
      restricted = false
      const root = await tempRoot()
      const source = file(`restricted-${phase}`, { provider: 'google_drive' })
      await requestRendition(source)
      let dispatched = false
      const deps = dependencies(source, {
        stageSource: async (_file, { destination }) => {
          await writeFile(destination, 'abc')
          if (phase === 'stage') restricted = true
        },
        dispatch: async ({ outputDir }) => {
          dispatched = true
          await writeFile(path.join(outputDir, 'preview.webp'), await sharp({ create: { width: 32, height: 32, channels: 3, background: '#336699' } }).webp().toBuffer())
          restricted = true
          return { state: 'ready', image: 'preview.webp' }
        },
      })
      await processNext(root, source, deps)
      assert.equal(dispatched, phase === 'render')
      assert.equal(await readManifest(artifactDirectory(source), renditionVersion(source)), undefined)
    }
  } finally {
    prisma.mediaRecoveryJob.findFirst = findJob
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  }
})
