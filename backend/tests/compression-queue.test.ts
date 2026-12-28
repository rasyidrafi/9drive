import { onTestFinished, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const MiB = 1024n * 1024n
const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { sourceVersion } = require('../src/modules/media/version.js') as typeof import('../src/modules/media/version.js')
const { installDependencies } = require('../src/modules/compression/dependencies.js') as typeof import('../src/modules/compression/dependencies.js')
const { compressionTaskFor, enqueueAutomaticInTransaction, queueManual } = require('../src/modules/compression/queue.js') as typeof import('../src/modules/compression/queue.js')
const { commitGoogleSession } = require('../src/modules/uploads/google-session.js') as typeof import('../src/modules/uploads/google-session.js')

type FileRow = {
  id: string; userId: string; connectedAccountId: string; folderId: string | null
  provider: string; providerFileId: string; name: string; mimeType: string; sizeBytes: bigint
  checksum: string | null; status: string; starred: boolean; capturedAt: Date | null
  galleryAt: Date; mediaIndexedAt: Date | null; uploadedAt: Date | null; aiAutomationProcessedAt: Date | null
  createdAt: Date; updatedAt: Date; deletedAt: Date | null; compressedVersion: string | null
}
type FolderRow = { id: string; userId: string; parentId: string | null; deletedAt: Date | null }

function row(id: string, fields: Partial<FileRow> = {}): FileRow {
  return {
    id, userId: 'owner', connectedAccountId: 'account', folderId: null, provider: 's3',
    providerFileId: `provider-${id}`, name: `${id}.bin`, mimeType: 'image/jpeg', sizeBytes: 6n * MiB,
    checksum: `md5-${id}`, status: 'active', starred: false, capturedAt: null, galleryAt: new Date(0),
    mediaIndexedAt: null, uploadedAt: null, aiAutomationProcessedAt: null, createdAt: new Date(0),
    updatedAt: new Date(0), deletedAt: null, compressedVersion: null, ...fields,
  }
}

function cloneMap<K, V>(map: Map<K, V>) {
  return new Map(map)
}

function memoryDb() {
  const users = new Map<string, { id: string; status: string }>([
    ['owner', { id: 'owner', status: 'active' }],
    ['other', { id: 'other', status: 'active' }],
  ])
  const policies = new Map<string, { userId: string; automatic: boolean; mode: string; imageMiB: number; videoMiB: number }>()
  const files = new Map<string, FileRow>()
  const folders = new Map<string, FolderRow>()
  const jobs = new Map<string, any>()
  const mediaJobs = new Map<string, any>()
  const sessions = new Map<string, any>()
  const locks = new Set<string>()
  const events: Array<{ type: string; fileId: string; userId?: string }> = []
  let nextFile = 1
  let nextJob = 1

  const matchesFile = (file: FileRow, where: any) => {
    if (where.userId !== undefined && file.userId !== where.userId) return false
    if (where.id !== undefined) {
      if (typeof where.id === 'string' && file.id !== where.id) return false
      if (where.id?.in && !where.id.in.includes(file.id)) return false
    }
    if (where.status !== undefined && file.status !== where.status) return false
    for (const key of ['connectedAccountId', 'provider', 'providerFileId', 'name', 'checksum', 'mimeType'] as const) {
      if (where[key] !== undefined && file[key] !== where[key]) return false
    }
    if (where.deletedAt === null && file.deletedAt !== null) return false
    if (where.deletedAt instanceof Date && file.deletedAt?.getTime() !== where.deletedAt.getTime()) return false
    if (where.folderId?.in && !where.folderId.in.includes(file.folderId)) return false
    return true
  }

  const matchesSession = (session: any, where: any) => {
    if (where.id !== undefined && session.id !== where.id) return false
    if (where.userId !== undefined && session.userId !== where.userId) return false
    if (where.targetConnectedAccountId !== undefined && session.targetConnectedAccountId !== where.targetConnectedAccountId) return false
    if (typeof where.status === 'string' && session.status !== where.status) return false
    if (where.status?.not && session.status === where.status.not) return false
    if (where.s3UpdatedAt !== undefined && session.s3UpdatedAt?.getTime() !== where.s3UpdatedAt?.getTime()) return false
    return true
  }

  const db = {
    user: {
      findUnique: async ({ where }: any) => users.get(where.id) ?? null,
    },
    compressionPolicy: {
      findUnique: async ({ where }: any) => policies.get(where.userId) ?? null,
    },
    $executeRaw: async (sql: TemplateStringsArray, owner: string, id: string, version: string) => {
      assert.match(sql.join('?'), /UPDATE compression_jobs SET priority = 4/)
      const job = jobs.get(`${id}:${version}`)
      if (!job || job.userId !== owner || job.status !== 'queued' || job.priority >= 4) return 0
      job.priority = 4
      return 1
    },
    mediaPolicy: { findUnique: async () => null },
    folder: {
      findMany: async ({ where }: any) => [...folders.values()]
        .filter(folder => folder.userId === where.userId &&
          (where.deletedAt === null ? folder.deletedAt === null : true))
        .map(folder => ({ ...folder })),
    },
    file: {
      findMany: async ({ where }: any) => [...files.values()]
        .filter(file => matchesFile(file, where))
        .map(file => ({ ...file })),
      findFirst: async ({ where }: any) => {
        const file = [...files.values()].find(item => matchesFile(item, where))
        return file ? { ...file } : null
      },
      create: async ({ data }: any) => {
        const id = data.id ?? data.providerFileId ?? `file-${nextFile++}`
        const file = row(id, data)
        files.set(id, file)
        return { ...file }
      },
      update: async ({ where, data }: any) => {
        const current = files.get(where.id)
        if (!current) throw new Error('missing file')
        const next = { ...current, ...data }
        files.set(where.id, next)
        return { ...next }
      },
      updateMany: async ({ where, data }: any) => {
        let count = 0
        for (const [id, file] of files) {
          if (!matchesFile(file, where)) continue
          files.set(id, { ...file, ...data })
          count++
        }
        return { count }
      },
    },
    uploadSession: {
      findFirst: async ({ where }: any) => [...sessions.values()].find(session => matchesSession(session, where)) ?? null,
      updateMany: async ({ where, data }: any) => {
        let count = 0
        for (const [id, session] of sessions) {
          if (!matchesSession(session, where)) continue
          sessions.set(id, { ...session, ...data })
          count++
        }
        return { count }
      },
      update: async ({ where, data }: any) => {
        const current = sessions.get(where.id)
        if (!current) throw new Error('missing session')
        const next = { ...current, ...data }
        sessions.set(where.id, next)
        return { ...next }
      },
    },
    compressionJob: {
      updateMany: async ({ where, data }: any) => {
        const current = jobs.get(`${where.fileId}:${where.sourceVersion}`)
        if (!current || !Object.keys(where).every(key => current[key] === where[key])) return { count: 0 }
        Object.assign(current, data)
        return { count: 1 }
      },
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0
        for (const input of data) {
          const key = `${input.fileId}:${input.sourceVersion}`
          if (jobs.has(key)) {
            if (!skipDuplicates) throw new Error('duplicate compression job')
            continue
          }
          const now = new Date(nextJob)
          jobs.set(key, {
            ...input, id: `job-${nextJob++}`, status: input.status ?? 'queued', attempt: 0,
            outputMime: null, outputBytes: null, sha256: null, sourceEtag: null, objectId: null,
            outputEtag: null, expiresAt: null, workerId: null, leaseHash: null, leaseExpiresAt: null,
            availableAt: now, errorCode: null, createdAt: now, updatedAt: now,
          })
          count++
        }
        return { count }
      },
    },
    mediaJob: {
      createMany: async ({ data, skipDuplicates }: any) => {
        let count = 0
        for (const input of data) {
          const key = `${input.fileId}:${input.task}:${input.sourceVersion}:${input.profileVersion}`
          if (mediaJobs.has(key)) {
            if (!skipDuplicates) throw new Error('duplicate media job')
            continue
          }
          mediaJobs.set(key, {
            ...input, id: `media-${mediaJobs.size + 1}`, status: 'queued', attempt: 0, availableAt: new Date(0),
            workerId: null, leaseHash: null, leaseExpiresAt: null, errorCode: null, outputKey: null,
            outputBytes: null, createdAt: new Date(0), updatedAt: new Date(0),
          })
          count++
        }
        return { count }
      },
    },
    $queryRaw: async (sql: TemplateStringsArray, ...params: any[]) => {
      const text = sql.join('?')
      assert.match(text, /FOR UPDATE/)
      if (text.includes('FROM media_jobs')) {
        const [fileId, task, version, profileVersion] = params
        const found = mediaJobs.get(`${fileId}:${task}:${version}:${profileVersion}`)
        return found ? [{ ...found }] : []
      }
      assert.match(text, /FROM files/)
      assert.match(text, /compressedVersion/)
      assert.doesNotMatch(text, /compressed_version/)
      const [fileId, userId] = params
      events.push({ type: 'lock', fileId, userId })
      const file = files.get(fileId)
      if (!file || file.userId !== userId || file.status !== 'active' || file.deletedAt != null) return []
      locks.add(fileId)
      return [{ ...file }]
    },
  }

  return {
    db, users, policies, files, folders, jobs, mediaJobs, sessions, locks, events,
    putFile(file: FileRow) { files.set(file.id, file); return file },
    putFolder(folder: FolderRow) { folders.set(folder.id, folder); return folder },
    snapshot() {
      return {
        users: cloneMap(users), policies: cloneMap(policies), files: cloneMap(files), folders: cloneMap(folders),
        jobs: cloneMap(jobs), mediaJobs: cloneMap(mediaJobs), sessions: cloneMap(sessions),
      }
    },
    restore(snapshot: ReturnType<typeof this.snapshot>) {
      for (const [target, source] of [
        [users, snapshot.users], [policies, snapshot.policies], [files, snapshot.files], [folders, snapshot.folders],
        [jobs, snapshot.jobs], [mediaJobs, snapshot.mediaJobs], [sessions, snapshot.sessions],
      ] as Array<[Map<string, any>, Map<string, any>]>) {
        target.clear()
        for (const [key, value] of source) target.set(key, value)
      }
    },
  }
}

function install(fixture = memoryDb()) {
  const original = Reflect.get(prisma, '$transaction')
  Reflect.set(prisma, '$transaction', async (run: Function) => {
    fixture.locks.clear()
    const snapshot = fixture.snapshot()
    try {
      return await run(fixture.db)
    } catch (error) {
      fixture.restore(snapshot)
      throw error
    } finally {
      fixture.locks.clear()
    }
  })
  onTestFinished(() => { Reflect.set(prisma, '$transaction', original) })
  return fixture
}

function installDelay(fixture: ReturnType<typeof memoryDb>, throwOn?: string) {
  const calls: Array<{ tx: unknown; userId: string; fileId: string }> = []
  installDependencies({
    delayAi: async ({ tx, userId, fileId }) => {
      assert.ok(fixture.locks.has(fileId), 'delayAi must run while the file row is locked')
      calls.push({ tx, userId, fileId })
      if (throwOn === fileId) throw new Error('injected delay failure')
    },
    retireAi: async () => undefined,
  })
  onTestFinished(() => {
    installDependencies({ delayAi: async () => undefined, retireAi: async () => undefined })
  })
  return calls
}

test('compression tasks accept supported image and video MIME types only', () => {
  for (const mime of ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/heic', 'image/heif', 'IMAGE/PNG', 'image/tiff', 'image/bmp'])
    assert.equal(compressionTaskFor(mime), 'image.compress')
  for (const mime of ['video/mp4', 'VIDEO/QUICKTIME', 'video/webm', 'video/avi', 'video/x-matroska'])
    assert.equal(compressionTaskFor(mime), 'video.compress')
  for (const mime of ['image/svg+xml', 'image/', 'video/', 'application/pdf'])
    assert.equal(compressionTaskFor(mime), null)
})

test('google_drive jobs stay gated until conditional writes are verifiable', async () => {
  const fixture = install()
  const calls = installDelay(fixture)
  const previous = process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
  onTestFinished(() => {
    if (previous === undefined) delete process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
    else process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES = previous
  })
  delete process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'review', imageMiB: 5, videoMiB: 100 })

  const drive = fixture.putFile(row('drive', { provider: 'google_drive', sizeBytes: 50n * MiB }))
  const auto = (file: FileRow) => prisma.$transaction(tx => enqueueAutomaticInTransaction(tx, file))
  assert.equal(await auto(drive), 0)
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['drive'], folderIds: [], expectedMode: 'review' }), { queued: 0, skipped: 1 })
  assert.equal(fixture.jobs.size, 0)
  assert.equal(calls.length, 0)

  process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES = 'true'
  assert.equal(await auto(drive), 1)
  const manual = fixture.putFile(row('drive-manual', { provider: 'google_drive' }))
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['drive-manual'], folderIds: [], expectedMode: 'review' }), { queued: 1, skipped: 0 })
  assert.equal(calls.length, 2)
})

test('manual queue walks owned recursive folders without a size threshold and snapshots expectedMode', async () => {
  const fixture = install()
  fixture.policies.set('owner', { userId: 'owner', automatic: false, mode: 'review', imageMiB: 5, videoMiB: 100 })
  const calls = installDelay(fixture)

  fixture.putFolder({ id: 'root', userId: 'owner', parentId: null, deletedAt: null })
  fixture.putFolder({ id: 'child', userId: 'owner', parentId: 'root', deletedAt: null })
  fixture.putFolder({ id: 'deep', userId: 'owner', parentId: 'child', deletedAt: null })
  fixture.putFolder({ id: 'deleted-folder', userId: 'owner', parentId: 'root', deletedAt: new Date(1) })
  fixture.putFolder({ id: 'foreign-folder', userId: 'other', parentId: null, deletedAt: null })

  const tiny = fixture.putFile(row('tiny', { folderId: 'root', sizeBytes: 1n }))
  const png = fixture.putFile(row('png', { folderId: 'child', mimeType: 'image/png', sizeBytes: 2n }))
  const video = fixture.putFile(row('video', { folderId: 'deep', mimeType: 'video/mp4', sizeBytes: 3n }))
  const pdf = fixture.putFile(row('pdf', { folderId: 'child', mimeType: 'application/pdf', sizeBytes: 4n }))
  const compressed = fixture.putFile(row('compressed', { folderId: 'root' }))
  compressed.compressedVersion = sourceVersion(compressed)
  const deletedFile = fixture.putFile(row('deleted-file', { status: 'deleted', deletedAt: new Date(2) }))
  const foreign = fixture.putFile(row('foreign-file', { userId: 'other', providerFileId: 'provider-foreign-file' }))
  fixture.putFile(row('in-deleted-folder', { folderId: 'deleted-folder' }))
  fixture.putFile(row('in-foreign-folder', { folderId: 'foreign-folder', userId: 'other', providerFileId: 'provider-foreign' }))

  const result = await queueManual({
    userId: 'owner',
    fileIds: ['tiny', 'tiny', deletedFile.id, foreign.id],
    folderIds: ['root', 'root', 'foreign-folder'],
    expectedMode: 'review',
  })

  assert.deepEqual(result, { queued: 3, skipped: 4 })
  assert.equal(fixture.jobs.size, 3)
  for (const file of [tiny, png, video]) {
    const job = [...fixture.jobs.values()].find(item => item.fileId === file.id)
    assert.ok(job)
    assert.equal(job.sourceVersion, sourceVersion(file))
    assert.equal(job.priority, 4)
    assert.equal(job.mode, 'review')
    assert.equal(job.status, 'queued')
    assert.equal(job.originalBytes, file.sizeBytes)
    assert.equal(job.mimeType, file.mimeType.toLowerCase())
    assert.equal(job.outputMime, null)
  }
  assert.equal([...fixture.jobs.values()].find(job => job.fileId === 'tiny')!.task, 'image.compress')
  assert.equal([...fixture.jobs.values()].find(job => job.fileId === 'video')!.task, 'video.compress')
  assert.deepEqual(calls.map(call => call.userId), ['owner', 'owner', 'owner'])
  assert.deepEqual(new Set(calls.map(call => call.fileId)), new Set(['tiny', 'png', 'video']))
  const lockFirst = fixture.events.findIndex(event => event.type === 'lock' && event.fileId === 'tiny')
  assert.ok(lockFirst >= 0)
})

test('manual compression reopens only a skipped version, even below threshold in replace mode', async () => {
  const fixture = install()
  installDelay(fixture)
  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'replace', imageMiB: 5, videoMiB: 100 })
  fixture.putFile(row('clip', { mimeType: 'video/x-matroska', sizeBytes: 1n * MiB }))
  const manual = () => queueManual({ userId: 'owner', fileIds: ['clip'], folderIds: [], expectedMode: 'replace' })
  assert.equal((await manual()).queued, 1)
  const job = [...fixture.jobs.values()][0]
  Object.assign(job, { status: 'skipped', errorCode: 'VIDEO_CONTAINER', attempt: 1 })
  assert.equal((await manual()).queued, 1)
  assert.equal(job.errorCode, null)
  assert.equal(job.attempt, 0)
  assert.equal(job.status, 'queued')
  assert.equal(job.mode, 'replace')
  assert.equal((await manual()).queued, 0)
  assert.equal(fixture.jobs.size, 1)
})

test('manual queue protects disabled users, stale policy modes, compressed versions, and existing job rows', async () => {
  const fixture = install()
  const calls = installDelay(fixture)
  fixture.policies.set('owner', { userId: 'owner', automatic: false, mode: 'replace', imageMiB: 5, videoMiB: 100 })
  const photo = fixture.putFile(row('photo', { sizeBytes: 100n }))

  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['photo'], folderIds: [], expectedMode: 'review' }), { queued: 0, skipped: 0 })
  assert.equal(fixture.jobs.size, 0)

  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['photo'], folderIds: [], expectedMode: 'replace' }), { queued: 1, skipped: 0 })
  const original = [...fixture.jobs.values()][0]
  assert.equal(original.mode, 'replace')
  assert.equal(calls.length, 1)

  // Changing policy never approves or rewrites an existing job.
  fixture.policies.set('owner', { userId: 'owner', automatic: false, mode: 'review', imageMiB: 5, videoMiB: 100 })
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['photo'], folderIds: [], expectedMode: 'replace' }), { queued: 0, skipped: 0 })
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['photo'], folderIds: [], expectedMode: 'review' }), { queued: 0, skipped: 1 })
  assert.equal(fixture.jobs.size, 1)
  assert.equal(original.mode, 'replace')
  assert.equal(calls.length, 1, 'a duplicate insert does not delay AI twice')

  // A new content version gets its own job; the older job row is preserved.
  photo.checksum = 'replaced-md5'
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: ['photo'], folderIds: [], expectedMode: 'review' }), { queued: 1, skipped: 0 })
  assert.equal(fixture.jobs.size, 2)
  assert.ok(fixture.jobs.has(`photo:${sourceVersion(row('photo', { sizeBytes: 100n }))}`))
  assert.ok(fixture.jobs.has(`photo:${sourceVersion(photo)}`))

  fixture.policies.delete('owner')
  const defaultMode = fixture.putFile(row('default-mode', { mimeType: 'image/png', sizeBytes: 1n }))
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: [defaultMode.id], folderIds: [], expectedMode: 'replace' }), { queued: 0, skipped: 0 })
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: [defaultMode.id], folderIds: [], expectedMode: 'review' }), { queued: 1, skipped: 0 })
  assert.equal([...fixture.jobs.values()].find(job => job.fileId === defaultMode.id)!.mode, 'review')

  fixture.policies.set('owner', { userId: 'owner', automatic: false, mode: 'review', imageMiB: 5, videoMiB: 100 })
  fixture.users.set('owner', { id: 'owner', status: 'disabled' })
  const blocked = fixture.putFile(row('blocked', { mimeType: 'video/mp4' }))
  const before = fixture.jobs.size
  assert.deepEqual(await queueManual({ userId: 'owner', fileIds: [blocked.id], folderIds: ['root'], expectedMode: 'review' }), { queued: 0, skipped: 0 })
  assert.equal(fixture.jobs.size, before)
  assert.equal(calls.length, 3)
})

test('automatic queue is strict at thresholds, obeys policy snapshots, and skips existing versions and disabled users', async () => {
  const fixture = install()
  const calls = installDelay(fixture)
  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'review', imageMiB: 5, videoMiB: 100 })
  const auto = (file: FileRow) => prisma.$transaction(tx => enqueueAutomaticInTransaction(tx, file))

  const exactImage = fixture.putFile(row('exact-image', { sizeBytes: 5n * MiB }))
  assert.equal(await auto(exactImage), 0)
  const overImage = fixture.putFile(row('over-image', { sizeBytes: 5n * MiB + 1n }))
  assert.equal(await auto(overImage), 1)
  assert.equal(await auto(overImage), 0, 'automatic dedup is idempotent')
  assert.equal(calls.length, 1)

  const exactVideo = fixture.putFile(row('exact-video', { mimeType: 'video/mp4', sizeBytes: 100n * MiB }))
  assert.equal(await auto(exactVideo), 0)
  const overVideo = fixture.putFile(row('over-video', { mimeType: 'video/mp4', sizeBytes: 100n * MiB + 1n }))
  assert.equal(await auto(overVideo), 1)

  const imageJob = [...fixture.jobs.values()].find(job => job.fileId === 'over-image')!
  const videoJob = [...fixture.jobs.values()].find(job => job.fileId === 'over-video')!
  assert.equal(imageJob.mode, 'review')
  assert.equal(imageJob.task, 'image.compress')
  assert.equal(imageJob.sourceVersion, sourceVersion(overImage))
  assert.equal(videoJob.task, 'video.compress')

  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'replace', imageMiB: 1, videoMiB: 2 })
  const customExact = fixture.putFile(row('custom-exact', { sizeBytes: 1n * MiB }))
  assert.equal(await auto(customExact), 0)
  const customOver = fixture.putFile(row('custom-over', { sizeBytes: 1n * MiB + 1n }))
  assert.equal(await auto(customOver), 1)
  assert.equal([...fixture.jobs.values()].find(job => job.fileId === 'custom-over')!.mode, 'replace')
  const customVideo = fixture.putFile(row('custom-video', { mimeType: 'video/webm', sizeBytes: 2n * MiB + 1n }))
  assert.equal(await auto(customVideo), 1)

  fixture.policies.set('owner', { userId: 'owner', automatic: false, mode: 'review', imageMiB: 5, videoMiB: 100 })
  const manualOnly = fixture.putFile(row('manual-only', { sizeBytes: 500n * MiB }))
  assert.equal(await auto(manualOnly), 0)

  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'review', imageMiB: 5, videoMiB: 100 })
  const svg = fixture.putFile(row('svg', { mimeType: 'image/svg+xml', sizeBytes: 500n * MiB }))
  const inactive = fixture.putFile(row('inactive', { status: 'deleted', deletedAt: new Date(1) }))
  const zero = fixture.putFile(row('zero', { sizeBytes: 0n }))
  const alreadyCompressed = fixture.putFile(row('already-compressed', { sizeBytes: 50n * MiB }))
  alreadyCompressed.compressedVersion = sourceVersion(alreadyCompressed)
  const oldCompressedMarker = fixture.putFile(row('old-marker', { sizeBytes: 50n * MiB, compressedVersion: '0'.repeat(64) }))
  for (const file of [svg, inactive, zero, alreadyCompressed]) assert.equal(await auto(file), 0)
  assert.equal(await auto(oldCompressedMarker), 1, 'only the current compressed content version is protected')

  fixture.users.set('owner', { id: 'owner', status: 'disabled' })
  const disabledFile = fixture.putFile(row('disabled-file', { sizeBytes: 50n * MiB }))
  assert.equal(await auto(disabledFile), 0)

  fixture.users.set('owner', { id: 'owner', status: 'active' })
  fixture.policies.delete('owner')
  const noPolicy = fixture.putFile(row('no-policy', { sizeBytes: 50n * MiB }))
  assert.equal(await auto(noPolicy), 0)
})

test('upload publication queues automatic compression atomically but replays do not enqueue old files', async () => {
  const fixture = install()
  const calls = installDelay(fixture)
  const previousDriveFlag = process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
  process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES = 'true'
  onTestFinished(() => {
    if (previousDriveFlag === undefined) delete process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES
    else process.env.COMPRESSION_DRIVE_CONDITIONAL_WRITES = previousDriveFlag
  })
  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'review', imageMiB: 5, videoMiB: 100 })
  const session = {
    id: 'session-1', userId: 'owner', targetConnectedAccountId: 'account', folderId: null,
    fileName: 'photo.jpg', mimeType: 'image/jpeg', sizeBytes: 6n * MiB, status: 'google_busy', s3UpdatedAt: new Date(),
  }
  fixture.sessions.set(session.id, { ...session })

  const first = await commitGoogleSession(session as any, { accountId: 'account', response: Response.json({
    id: 'remote-photo', name: 'photo.jpg', mimeType: 'image/jpeg', md5Checksum: 'remote-md5',
  }) })
  assert.equal(first.first, true)
  assert.equal(fixture.files.size, 1)
  const published = [...fixture.files.values()][0]
  assert.equal(fixture.jobs.size, 1)
  const job = [...fixture.jobs.values()][0]
  assert.equal(job.fileId, published.id)
  assert.equal(job.task, 'image.compress')
  assert.equal(job.sourceVersion, sourceVersion(published))
  assert.equal(job.mode, 'review')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].fileId, published.id)

  // A replay is not a new publication: even if its old job was removed, it
  // must not be queued again under current policy.
  fixture.jobs.clear()
  const replay = await commitGoogleSession(session as any, { accountId: 'account', response: Response.json({
    id: 'remote-photo', name: 'photo.jpg', mimeType: 'image/jpeg', md5Checksum: 'remote-md5',
  }) })
  assert.equal(replay.first, false)
  assert.equal(fixture.jobs.size, 0)
  assert.equal(calls.length, 1)

  // A provider-sync race that this upload completion actually publishes is a
  // first publication, so it may queue once.
  fixture.putFile(row('synced', {
    provider: 'google_drive', providerFileId: 'remote-synced', name: 'synced.jpg', mimeType: 'image/jpeg',
    sizeBytes: 6n * MiB, checksum: 'sync-md5',
  }))
  const raceSession = {
    id: 'session-2', userId: 'owner', targetConnectedAccountId: 'account', folderId: null,
    fileName: 'synced.jpg', mimeType: 'image/jpeg', sizeBytes: 6n * MiB, status: 'google_busy', s3UpdatedAt: new Date(),
  }
  fixture.sessions.set(raceSession.id, { ...raceSession })
  const raced = await commitGoogleSession(raceSession as any, { accountId: 'account', response: Response.json({
    id: 'remote-synced', name: 'synced.jpg', mimeType: 'image/jpeg', md5Checksum: 'sync-md5',
  }) })
  assert.equal(raced.first, true)
  assert.equal(fixture.jobs.size, 1)
  assert.equal([...fixture.jobs.values()][0].fileId, 'synced')

  // A failure in the dependency hook rolls the whole publication transaction
  // back, including the file row, upload session transition and job insert.
  installDelay(fixture, 'atomic-provider')
  fixture.policies.set('owner', { userId: 'owner', automatic: true, mode: 'review', imageMiB: 5, videoMiB: 100 })
  const failedSession = {
    id: 'session-3', userId: 'owner', targetConnectedAccountId: 'account', folderId: null,
    fileName: 'large.jpg', mimeType: 'image/jpeg', sizeBytes: 6n * MiB, status: 'google_busy', s3UpdatedAt: new Date(),
  }
  fixture.sessions.set(failedSession.id, { ...failedSession })
  await assert.rejects(commitGoogleSession(failedSession as any, { accountId: 'account', response: Response.json({
    id: 'atomic-provider', name: 'large.jpg', mimeType: 'image/jpeg', md5Checksum: 'atomic-md5',
  }) }), /injected delay failure/)
  assert.equal([...fixture.files.values()].filter(file => file.providerFileId === 'atomic-provider').length, 0)
  assert.equal(fixture.sessions.get(failedSession.id)!.status, 'google_busy')
  assert.equal([...fixture.jobs.values()].filter(job => job.fileId === 'atomic-provider').length, 0)
})

test('automatic jobs snapshot ordered profiles and manual jobs pin only the requested worker', async () => {
  const fixture = install()
  installDelay(fixture)
  const { workerProfile, higherPriority } = await import('../src/modules/compression/worker-plan.js')
  const first = { workerId: 'cpu', profileId: 'efficient' }
  const other = { workerId: 'laptop', profileId: 'default' }
  const workerPlan = JSON.stringify({ preferences: [first, other] })
  const policy = { userId: 'owner', automatic: true, mode: 'review', imageMiB: 5, videoMiB: 100, workerPlan }
  fixture.policies.set('owner', policy)
  const file = fixture.putFile(row('auto-night', { mimeType: 'video/mp4', sizeBytes: 110n * MiB }))
  await prisma.$transaction(tx => enqueueAutomaticInTransaction(tx, file))
  const manual = fixture.putFile(row('manual-night', { mimeType: 'video/mp4' }))
  await queueManual({ userId: 'owner', expectedMode: 'review', folderIds: [], fileIds: [manual.id], override: { choice: other, tasks: ['video.compress'] } })
  const [autoJob, manualJob] = [...fixture.jobs.values()]
  assert.equal(autoJob.workerPlan, workerPlan)
  assert.equal(workerProfile(autoJob, 'cpu'), 'efficient')
  assert.deepEqual(higherPriority(autoJob, 'laptop'), ['cpu'])
  assert.equal(workerProfile(manualJob, 'cpu'), null)
  assert.equal(workerProfile(manualJob, 'laptop'), 'default')
  assert.equal(policy.workerPlan, workerPlan)
})
