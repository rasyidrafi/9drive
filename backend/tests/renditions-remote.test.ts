import { fixtureReceipt } from './fixture-artifact.js'
import { afterEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { ConnectedAccount, File } from '@prisma/client'
import sharp from 'sharp'
import { artifactDirectory, ensureRoot, requestRendition } from '../src/modules/renditions/queue.js'
import { renderRemoteFrame } from '../src/modules/renditions/remote-render.js'
import type { RemoteDispatcher } from '../src/modules/renditions/remote-types.js'
import { nextRenditionJob, processRenditionJob, type WorkerDependencies } from '../src/modules/renditions/worker.js'
import { processManualFrame } from '../src/modules/renditions/manual-frame-queue.js'
import { sourceVersion } from '../src/modules/media/version.js'

const env = { ...process.env }
const roots: string[] = []
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith('RENDITION_')) delete process.env[key]
  for (const [key, value] of Object.entries(env)) if (key.startsWith('RENDITION_')) process.env[key] = value
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'renditions-remote-test-'))
  roots.push(root)
  process.env.RENDITION_ROOT = root
  await ensureRoot(root)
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
    ...overrides,
  }
}

async function webp(width: number, height: number): Promise<Buffer> {
  return await sharp({ create: { width, height, channels: 3, background: '#336699' } }).webp().toBuffer()
}

async function processNext(root: string, source: File, deps = dependencies(source)): Promise<void> {
  const kind = source.mimeType.startsWith('image/') ? 'image' : 'video'
  const job = await nextRenditionJob(root, kind)
  assert.ok(job)
  assert.equal(await processRenditionJob(job, { root, deps, shutdown: new AbortController().signal }), true)
}

async function hlsFiles(directory: string): Promise<void> {
  for (const [name, mime] of Object.entries({ 'master.m3u8': 'application/vnd.apple.mpegurl',
    '480p-playlist.m3u8': 'application/vnd.apple.mpegurl', '480p-init.mp4': 'video/mp4', '480p-segment-0001.m4s': 'video/iso.segment' })) {
    await writeFile(path.join(directory, name), JSON.stringify(fixtureReceipt(name, Buffer.from(name), mime)))
  }
}

test('remote image rendition validates and publishes a flat preview', async () => {
  const root = await tempRoot()
  const source = file()
  let call: Parameters<RemoteDispatcher>[0] | undefined
  const dispatch: RemoteDispatcher = async options => {
    call = options
    await writeFile(path.join(options.outputDir, 'preview.webp'), JSON.stringify(fixtureReceipt('preview.webp', await webp(64, 64))))
    return { state: 'ready', image: 'preview.webp' }
  }
  await requestRendition(source)
  await processNext(root, source, dependencies(source, { dispatch }))
  assert.ok(call)
  assert.equal(call.task, 'image.rendition')
  assert.equal(call.sourceRef.id, source.id)
  assert.equal(call.sourceRef.size, Number(source.sizeBytes))
  assert.equal('input' in call, false)
  assert.equal(path.isAbsolute(call.outputDir), true)
  assert.equal(call.params.mimeType, 'image/jpeg')
  assert.equal(call.priority, 3)
  assert.deepEqual(await requestRendition(source), {
    state: 'ready', image: 'preview.webp', poster: undefined, storyboard: undefined, hls: undefined, remux: undefined,
  })
  const meta = JSON.parse(await readFile(path.join(artifactDirectory(source), 'preview.webp'), 'utf8'))
  assert.equal(meta.mime, 'image/webp')
})

test('an unavailable dispatcher never runs local rendering', async () => {
  process.env.RENDITION_MAX_ATTEMPTS = '1'
  const root = await tempRoot()
  const source = file('unavailable')
  const dispatch: RemoteDispatcher = async () => { throw new Error('worker unavailable') }
  await requestRendition(source)
  await processNext(root, source, dependencies(source, { dispatch }))
  assert.equal((await requestRendition(source)).state, 'failed')
  assert.equal(await stat(path.join(artifactDirectory(source), '.manifest.json')).then(() => true, () => false), false)
})

test('non-S3 rendition sources are neither staged nor dispatched', async () => {
  process.env.RENDITION_MAX_ATTEMPTS = '1'
  const root = await tempRoot()
  const source = file('non-s3', { provider: 'google' } as Partial<File>)
  let dispatched = false
  await requestRendition(source)
  await processNext(root, source, dependencies(source, {
    dispatch: async () => { dispatched = true; return {} },
  }))
  assert.equal(dispatched, false)
  assert.equal((await requestRendition(source)).state, 'failed')
})

test('remote artifact paths, symlinks and oversized files never publish', async () => {
  process.env.RENDITION_MAX_ATTEMPTS = '1'
  for (const [name, prepare] of [
    ['traversal', async (directory: string) => { await writeFile(path.join(directory, '..', 'escape'), 'x') }],
    ['symlink', async (directory: string) => { await symlink('/etc/passwd', path.join(directory, 'preview.webp')) }],
    ['oversized', async (directory: string) => { await writeFile(path.join(directory, 'preview.webp'), Buffer.alloc(9 * 1024 * 1024)) }],
  ] as const) {
    const root = await tempRoot()
    const source = file(name)
    const dispatch: RemoteDispatcher = async options => {
      await prepare(options.outputDir)
      return { state: 'ready', image: name === 'traversal' ? '../escape' : 'preview.webp' }
    }
    await requestRendition(source)
    await processNext(root, source, dependencies(source, { dispatch }))
    assert.equal((await requestRendition(source)).state, 'failed', name)
    assert.equal(await stat(path.join(artifactDirectory(source), '.manifest.json')).then(() => true, () => false), false, name)
  }
})

test('remote video rendition publishes flat HLS and poster artifacts', async () => {
  const root = await tempRoot()
  const source = file('video', { mimeType: 'video/mp4' })
  const dispatch: RemoteDispatcher = async options => {
    await writeFile(path.join(options.outputDir, 'poster.webp'), JSON.stringify(fixtureReceipt('poster.webp', await webp(64, 36))))
    await hlsFiles(options.outputDir)
    return { state: 'ready', poster: 'poster.webp', hls: 'master.m3u8' }
  }
  await requestRendition(source)
  await processNext(root, source, dependencies(source, { dispatch }))
  const result = await requestRendition(source)
  assert.equal(result.state, 'ready')
  assert.equal(result.poster, 'poster.webp')
  assert.equal(result.hls, 'master.m3u8')
  const artifact = artifactDirectory(source)
  assert.deepEqual((await readdir(artifact)).sort(), [
    '.manifest.json', '480p-init.mp4', '480p-playlist.m3u8', '480p-segment-0001.m4s', 'master.m3u8', 'poster.webp',
  ])
  assert.match(await readFile(path.join(artifact, 'master.m3u8'), 'utf8'), /processing\/[^/]+\/master\.m3u8\//)
})

test('a remote video result is used before the built-in direct path', async () => {
  const root = await tempRoot()
  const source = file('direct', { mimeType: 'video/mp4' })
  const dispatch: RemoteDispatcher = async options => {
    await writeFile(path.join(options.outputDir, 'poster.webp'), JSON.stringify(fixtureReceipt('poster.webp', await webp(64, 36))))
    return { state: 'ready', poster: 'poster.webp' }
  }
  await requestRendition(source)
  await processNext(root, source, dependencies(source, {
    dispatch,
  }))
  assert.equal((await requestRendition(source)).state, 'ready')
})

test('a remote video result does not run the built-in storyboard', async () => {
  process.env.RENDITION_STORYBOARD = 'true'
  const root = await tempRoot()
  const source = file('storyboard', { mimeType: 'video/mp4' })
  const dispatch: RemoteDispatcher = async options => {
    await writeFile(path.join(options.outputDir, 'poster.webp'), JSON.stringify(fixtureReceipt('poster.webp', await webp(64, 36))))
    return { state: 'ready', poster: 'poster.webp' }
  }
  await requestRendition(source)
  await processNext(root, source, dependencies(source, {
    dispatch,
  }))
})

test('remote manual frame extraction returns bounded still WebPs', async () => {
  const root = await tempRoot()
  const dispatch: RemoteDispatcher = async options => {
    await writeFile(path.join(options.outputDir, 'thumbnail.webp'), JSON.stringify(fixtureReceipt('thumbnail.webp', await webp(64, 36))))
    await writeFile(path.join(options.outputDir, 'poster.webp'), JSON.stringify(fixtureReceipt('poster.webp', await webp(128, 72))))
    return { thumbnail: 'thumbnail.webp', poster: 'poster.webp' }
  }
  const result = await renderRemoteFrame({
    dispatch,
    userId: 'owner',
    task: 'video.frame',
    sourceRef: { id: 'frame-source', version: '0'.repeat(64), size: 8 },
    scratch: root,
    outputDir: root,
    params: { mimeType: 'video/mp4', timestampMs: 500 },
    signal: new AbortController().signal,
    maxBytes: 8 * 1024 * 1024,
    priority: 4,
  })
  assert.ok(result)
  assert.equal(result.thumbnail.mime, 'image/webp')
  assert.equal(result.poster.mime, 'image/webp')
})

test('manual frame queue publishes receipts from remote extraction', async () => {
  const root = await tempRoot()
  const source = file('manual', { mimeType: 'video/mp4', sizeBytes: 8n })
  const connected = { ...source, connectedAccount: account() }
  const claim = {
    fileId: source.id, requestId: 'request', source: sourceVersion(source), timestampMs: 500,
    token: 'token', attempts: 1,
  }
  const row = {
    fileId: source.id, requestId: claim.requestId, requestSource: claim.source, requestStatus: 'running',
    requestTimestampMs: claim.timestampMs, requestX: 0.5, requestY: 0.5, claimToken: claim.token,
    claimExpiresAt: new Date(Date.now() + 60_000),
  }
  let published: { thumbnailReceipt?: ReturnType<typeof fixtureReceipt>; posterReceipt?: ReturnType<typeof fixtureReceipt> } | undefined
  const tx = {
    $queryRaw: async () => undefined,
    file: { findUnique: async () => connected, update: async () => undefined },
    thumbnailOverride: {
      findUnique: async () => row,
      update: async ({ data }: { data: { thumbnailReceipt?: ReturnType<typeof fixtureReceipt>; posterReceipt?: ReturnType<typeof fixtureReceipt> } }) => { published = data },
    },
  }
  const db = {
    file: { findUnique: async () => connected },
    thumbnailOverride: { updateMany: async () => ({ count: 1 }) },
    $transaction: async (run: (client: typeof tx) => Promise<boolean>) => await run(tx),
  }
  const dispatch: RemoteDispatcher = async options => {
    await writeFile(path.join(options.outputDir, 'thumbnail.webp'), JSON.stringify(fixtureReceipt('thumbnail.webp', await webp(64, 36))))
    await writeFile(path.join(options.outputDir, 'poster.webp'), JSON.stringify(fixtureReceipt('poster.webp', await webp(128, 72))))
    return { thumbnail: 'thumbnail.webp', poster: 'poster.webp' }
  }
  const completed = await processManualFrame(root, {
    db: db as never,
    claim: claim as never,
    deps: {
      dispatch,
    },
    shutdown: new AbortController().signal,
  })
  assert.equal(completed, true)
  assert.ok(published?.thumbnailReceipt)
  assert.ok(published?.posterReceipt)
  assert.equal(published.thumbnailReceipt.mime, 'image/webp')

  // The recovery can publish after source loading, while the remote frame is rendering.
  const { prisma } = await import('../src/config/prisma.js')
  const original = prisma.mediaRecoveryJob.findFirst
  const previous = process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
  let restrictedReads = 0
  let cleared = false
  const recoveryTx = { ...tx,
    mediaRecoveryJob: { findFirst: async () => {
      restrictedReads += 1
      return { sourceSha256: 'a'.repeat(64), file: { contentSha256: 'a'.repeat(64) } }
    } },
    thumbnailOverride: { ...tx.thumbnailOverride, update: async ({ data }: { data: { requestStatus?: string | null } }) => {
      cleared = data.requestStatus === null
    } },
  }
  try {
    process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = 'true'
    Reflect.set(prisma.mediaRecoveryJob, 'findFirst', async () => null)
    const fencedDb = { ...db, $transaction: async (run: (client: typeof recoveryTx) => Promise<boolean>) => await run(recoveryTx) }
    assert.equal(await processManualFrame(root, { db: fencedDb as never, claim: claim as never,
      deps: { dispatch }, shutdown: new AbortController().signal }), true)
    assert.equal(restrictedReads, 1)
    assert.equal(cleared, true)
  } finally {
    Reflect.set(prisma.mediaRecoveryJob, 'findFirst', original)
    if (previous === undefined) delete process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS
    else process.env.MEDIA_RECOVERY_ENFORCE_RESTRICTIONS = previous
  }
})
