import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, stat, utimes } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ConnectedAccount, File } from '@prisma/client'
import { runImageBackfillBatch } from './backfill.js'
import { cleanupRenditions } from './cleanup.js'
import { claimManualFrame, processManualFrame } from './manual-frame-queue.js'
import { ensureRoot, jobDirectory, loadJob, maxInputBytes, readJson, readManifest, releaseSlot, renditionKind, renditionRoot, renditionVersion, setting, syncDirectory, writeJsonAtomic, type Job, type Manifest, type OutputNames, type RenditionKind } from './queue.js'

type SourceFile = File & { connectedAccount: ConnectedAccount }
type Rendered = OutputNames & { state: 'ready' | 'original' }
export type WorkerDependencies = {
  loadFile: (id: string) => Promise<SourceFile | null>
  stageSource: (file: SourceFile, destination: string, signal: AbortSignal, prefixBytes?: bigint) => Promise<void>
  directFromPrefix?: (input: string, total: bigint, signal: AbortSignal) => Promise<boolean>
  renderImage: (input: string, outputDir: string, signal: AbortSignal) => Promise<Rendered>
  renderVideo: (input: string, outputDir: string, signal: AbortSignal) => Promise<Rendered>
  renderStoryboard?: (input: string, outputDir: string, signal: AbortSignal) => Promise<string | undefined>
  ownsLock?: () => Promise<boolean>
}

const names = ['image', 'poster', 'storyboard', 'hls', 'remux'] as const
const hex = /^[a-f0-9]{64}$/
const attemptsLimit = () => setting('RENDITION_MAX_ATTEMPTS', 3, 1, 20)
const timeoutMs = (kind: RenditionKind) => kind === 'image'
  ? setting('RENDITION_IMAGE_TIMEOUT_MS', 2 * 60_000, 100, 24 * 60 * 60_000)
  : setting('RENDITION_VIDEO_TIMEOUT_MS', 2 * 60 * 60_000, 100, 24 * 60 * 60_000)
const jobLimit = (kind: RenditionKind) => kind === 'image'
  ? setting('RENDITION_IMAGE_MAX_JOB_BYTES', 512 * 1024 ** 2, 1, 2 * 1024 ** 4)
  : setting('RENDITION_VIDEO_MAX_JOB_BYTES', 30 * 1024 ** 3, 1, 2 * 1024 ** 4)

async function list(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }) } catch { return [] }
}

async function removeJob(root: string, job: Job): Promise<void> {
  await rm(jobDirectory(root, job.kind, job.version), { recursive: true, force: true })
  await syncDirectory(path.join(root, 'jobs', job.kind))
  await releaseSlot(root, job.slot, job.slotToken)
}

function current(file: SourceFile | null, job: Job): file is SourceFile {
  return !!file && file.id === job.fileId && file.userId === job.userId
    && file.status === 'active' && file.deletedAt === null && file.connectedAccount?.status === 'connected'
    && file.connectedAccount.id === file.connectedAccountId && file.connectedAccount.userId === file.userId
    && renditionKind(file) === job.kind && renditionVersion(file) === job.version
    && file.sizeBytes > 0n && file.sizeBytes <= BigInt(maxInputBytes(job.kind))
}

// Reject symlinks and special files, bound both bytes and file count. The
// periodic watchdog is cooperative, not a substitute for a disk quota.
async function treeBytes(dir: string, limit: number): Promise<number> {
  let bytes = 0, seen = 0
  const pending = [dir]
  while (pending.length) {
    const base = pending.pop()!
    for (const entry of await readdir(base, { withFileTypes: true })) {
      if (++seen > 100_000) throw new Error('too many job files')
      const name = path.join(base, entry.name)
      const info = await lstat(name)
      if (info.isDirectory()) pending.push(name)
      else if (info.isFile()) bytes += info.size
      else throw new Error('invalid job file')
      if (bytes > limit) throw new Error('job size exceeded')
    }
  }
  return bytes
}

async function flushTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) await flushTree(target)
    else if (entry.isFile()) {
      const handle = await open(target, 'r')
      try { await handle.sync() } finally { await handle.close() }
    } else throw new Error('invalid artifact file')
  }
  await syncDirectory(dir)
}

function relativeOutputs(output: string, result: Rendered): OutputNames {
  const mapped: OutputNames = {}
  for (const key of names) {
    const value = result[key]
    if (value === undefined) continue
    if (typeof value !== 'string') throw new Error('invalid output path')
    const relative = path.relative(output, path.resolve(output, value)).split(path.sep).join('/')
    if (!relative || relative.startsWith('../') || relative === '..') throw new Error('output path escaped staging')
    mapped[key] = relative
  }
  return mapped
}

/**
 * Process exactly one job. A result is visible only after validation, a
 * current-source recheck and one atomic directory rename. Returns false if a
 * timed-out dependency ignored cancellation and the worker must exit.
 */
export async function processRenditionJob(root: string, original: Job, deps: WorkerDependencies, shutdown: AbortSignal): Promise<boolean> {
  const dir = jobDirectory(root, original.kind, original.version)
  const job = await loadJob(dir)
  if (!job || job.slotToken !== original.slotToken || job.version !== original.version || job.kind !== original.kind || job.status === 'failed') return true
  const holds = async () => !deps.ownsLock || await deps.ownsLock()
  const owns = async () => !shutdown.aborted && await holds()
  if (!await owns()) return true
  if (await readManifest(path.join(root, 'artifacts', job.version), job.version)) { await removeJob(root, job); return true }
  job.status = 'running'
  job.attempts++
  job.updatedAt = Date.now()
  await writeJsonAtomic(path.join(dir, 'job.json'), job)
  const scratch = await mkdtemp(path.join(root, 'scratch', `${job.kind}-${job.version}-`))
  const output = path.join(scratch, 'output')
  const input = path.join(scratch, 'source')
  await mkdir(output, { mode: 0o700 })
  const abort = new AbortController()
  const onShutdown = () => abort.abort(new Error('shutdown'))
  shutdown.addEventListener('abort', onShutdown, { once: true })
  if (shutdown.aborted) onShutdown()
  const deadline = setTimeout(() => abort.abort(new Error('deadline')), timeoutMs(job.kind))
  let monitoring = false
  const watchdog = setInterval(() => {
    if (monitoring || abort.signal.aborted) return
    monitoring = true
    void treeBytes(scratch, jobLimit(job.kind)).catch((error: NodeJS.ErrnoException) => {
      // FFmpeg and the renderers rename staged files while the watchdog
      // walks them. The final, quiescent size check below remains strict.
      if (error.code !== 'ENOENT') abort.abort(new Error('scratch limit'))
    }).finally(() => { monitoring = false })
  }, 1000)
  let unsettled = false
  const guarded = async <T>(work: Promise<T>): Promise<T> => {
    let settled = false
    const observed = work.finally(() => { settled = true })
    void observed.catch(() => {})
    let onAbort: (() => void) | undefined
    try {
      return await Promise.race([observed, new Promise<never>((_, reject) => {
        onAbort = () => reject(abort.signal.reason ?? new Error('aborted'))
        if (abort.signal.aborted) onAbort()
        else abort.signal.addEventListener('abort', onAbort, { once: true })
      })])
    } catch (error) {
      if (abort.signal.aborted && !settled) {
        await Promise.race([observed.catch(() => {}), sleep(5000)])
        unsettled = !settled
      }
      throw error
    } finally { if (onAbort) abort.signal.removeEventListener('abort', onAbort) }
  }
  try {
    let source = await guarded(deps.loadFile(job.fileId))
    if (!current(source, job)) { await removeJob(root, job); return true }
    let direct = false
    if (deps.directFromPrefix && source.mimeType.toLowerCase() === 'video/mp4' && source.sizeBytes > 2_097_152n && process.env.RENDITION_STORYBOARD !== 'true') {
      const prefix = path.join(scratch, 'prefix')
      await guarded(deps.stageSource(source, prefix, abort.signal, 2_097_152n))
      const stagedPrefix = await lstat(prefix)
      if (!stagedPrefix.isFile() || stagedPrefix.size !== 2_097_152) throw new Error('staged prefix size mismatch')
      await treeBytes(scratch, jobLimit(job.kind))
      direct = await guarded(deps.directFromPrefix(prefix, source.sizeBytes, abort.signal))
      await rm(prefix)
    }
    let rendered: Rendered = { state: 'original' }
    if (!direct) {
      await guarded(deps.stageSource(source, input, abort.signal))
      const staged = await lstat(input)
      if (!staged.isFile() || BigInt(staged.size) !== source.sizeBytes || staged.size > maxInputBytes(job.kind)) throw new Error('staged source size mismatch')
      await treeBytes(scratch, jobLimit(job.kind))
      rendered = await guarded((job.kind === 'image' ? deps.renderImage : deps.renderVideo)(input, output, abort.signal))
    }
    if (rendered.state !== 'ready' && rendered.state !== 'original') throw new Error('invalid renderer result')
    if (job.kind === 'video' && deps.renderStoryboard && process.env.RENDITION_STORYBOARD === 'true') {
      try {
        const storyboard = await guarded(deps.renderStoryboard(input, output, abort.signal))
        if (storyboard) rendered.storyboard = storyboard
      } catch (error) {
        if (abort.signal.aborted) throw error
        // Storyboards are optional. Other validated outputs remain usable.
      }
    }
    // Account for a small manifest/directory overhead as well as media bytes,
    // so a library of cached 'original' decisions is not invisible to quota.
    const bytes = (await treeBytes(output, jobLimit(job.kind))) + 4096
    await treeBytes(scratch, jobLimit(job.kind))
    const outputs = relativeOutputs(output, rendered)
    const publishedAt = Date.now()
    const manifest: Manifest = {
      version: job.version, state: Object.keys(outputs).length ? 'ready' : rendered.state, bytes, publishedAt,
      account: createHash('sha256').update(source.connectedAccountId).digest('hex'),
      queueMs: job.updatedAt - job.createdAt, renderMs: publishedAt - job.updatedAt, ...outputs,
    }
    await writeJsonAtomic(path.join(output, '.manifest.json'), manifest)
    if (!await readManifest(output, job.version)) throw new Error('invalid rendered artifacts')
    await flushTree(output)
    // Recheck both source identity and worker ownership after encoding. Even
    // if replacement races the last check, its new version cannot read this key.
    source = await guarded(deps.loadFile(job.fileId))
    if (!current(source, job)) { await removeJob(root, job); return true }
    if (abort.signal.aborted || !await owns()) throw new Error('worker stopped')
    const artifact = path.join(root, 'artifacts', job.version)
    if (!await readManifest(artifact, job.version)) {
      // Replace an incomplete/corrupt cache directory without exposing staging.
      try { await rename(artifact, path.join(root, 'trash', `${job.version}-${randomUUID()}`)) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (abort.signal.aborted || !await owns()) throw new Error('worker stopped')
      await rename(output, artifact)
      if (process.env.RENDITION_METRICS === 'true') {
        console.info('[renditions] published', { kind: job.kind, queueMs: manifest.queueMs, renderMs: manifest.renderMs,
          outputBytes: bytes, stagedBytes: direct ? 2_097_152 : Number(source.sizeBytes), attempts: job.attempts })
      }
      await syncDirectory(path.join(root, 'artifacts'))
    }
    await removeJob(root, job)
  } catch {
    if (await holds()) {
      const isShutdown = shutdown.aborted
      job.updatedAt = Date.now()
      if (isShutdown) job.attempts = Math.max(0, job.attempts - 1)
      job.status = job.attempts >= attemptsLimit() ? 'failed' : 'queued'
      const delay = setting('RENDITION_RETRY_BASE_MS', 30_000, 100, 60 * 60_000)
      job.availableAt = Date.now() + Math.min(delay * 2 ** Math.max(0, job.attempts - 1), 60 * 60_000)
      await writeJsonAtomic(path.join(dir, 'job.json'), job)
      if (job.status === 'failed') await releaseSlot(root, job.slot, job.slotToken)
    }
  } finally {
    clearTimeout(deadline)
    clearInterval(watchdog)
    shutdown.removeEventListener('abort', onShutdown)
    if (!unsettled) await rm(scratch, { recursive: true, force: true }).catch(() => {})
  }
  return !unsettled
}

/** Restart recovery is safe only after the per-kind worker lock is held. */
export async function recoverRunningJobs(root: string, kind: RenditionKind, owns?: () => Promise<boolean>): Promise<void> {
  for (const entry of await list(path.join(root, 'jobs', kind))) {
    if (owns && !await owns()) return
    if (!entry.isDirectory() || !hex.test(entry.name)) continue
    const dir = jobDirectory(root, kind, entry.name)
    const job = await loadJob(dir)
    if (!job || job.kind !== kind || job.version !== entry.name || job.status !== 'running') continue
    job.updatedAt = Date.now()
    job.status = job.attempts >= attemptsLimit() ? 'failed' : 'queued'
    job.availableAt = Date.now()
    await writeJsonAtomic(path.join(dir, 'job.json'), job)
    if (job.status === 'failed') await releaseSlot(root, job.slot, job.slotToken)
  }
}

export async function nextRenditionJob(root: string, kind: RenditionKind): Promise<Job | undefined> {
  const candidates: Array<{ job: Job; foreground: boolean }> = []
  for (const entry of await list(path.join(root, 'jobs', kind))) {
    if (!entry.isDirectory() || !hex.test(entry.name)) continue
    const dir = jobDirectory(root, kind, entry.name)
    const job = await loadJob(dir)
    if (!job || job.kind !== kind || job.version !== entry.name || job.status !== 'queued' || job.availableAt > Date.now()) continue
    let foreground = false
    try { await stat(path.join(dir, 'foreground')); foreground = true } catch { /* backfill */ }
    candidates.push({ job, foreground })
  }
  candidates.sort((a, b) => Number(b.foreground) - Number(a.foreground) || a.job.createdAt - b.job.createdAt)
  return candidates[0]?.job
}

async function acquireWorkerLock(root: string, kind: RenditionKind): Promise<{ owns: () => Promise<boolean>; release: () => Promise<void>; heartbeat: () => Promise<boolean> } | undefined> {
  const lock = path.join(root, 'locks', `worker-${kind}`)
  try { await mkdir(lock, { mode: 0o700 }) } catch {
    try {
      const age = Date.now() - (await stat(lock)).mtimeMs
      const stale = setting('RENDITION_WORKER_LOCK_STALE_MS', 60_000, 15_000, 60 * 60_000)
      if (age > stale) {
        const old = path.join(root, 'trash', `worker-lock-${kind}-${randomUUID()}`)
        await rename(lock, old)
        await rm(old, { recursive: true, force: true })
      }
    } catch { /* another worker recovered it */ }
    return undefined
  }
  const token = randomUUID()
  try { await writeJsonAtomic(path.join(lock, 'owner.json'), { token }) } catch (error) { await rm(lock, { recursive: true, force: true }); throw error }
  const owns = async () => (await readJson(path.join(lock, 'owner.json')) as { token?: string } | undefined)?.token === token
  return {
    owns,
    heartbeat: async () => {
      if (!await owns()) return false
      try { const now = new Date(); await utimes(lock, now, now); return await owns() } catch { return false }
    },
    release: async () => { if (await owns()) await rm(lock, { recursive: true, force: true }) },
  }
}

export async function runRenditionWorker(kind: RenditionKind, shutdown: AbortSignal): Promise<void> {
  const root = renditionRoot()
  if (!root) { console.warn('[renditions] RENDITION_ROOT is not configured; worker is disabled'); return }
  await ensureRoot(root)
  let lock: Awaited<ReturnType<typeof acquireWorkerLock>>
  while (!shutdown.aborted && !(lock = await acquireWorkerLock(root, kind))) {
    try { await sleep(5000, undefined, { signal: shutdown }) } catch { return }
  }
  if (!lock) return
  const localStop = new AbortController()
  const stop = () => localStop.abort()
  shutdown.addEventListener('abort', stop, { once: true })
  if (shutdown.aborted) stop()
  const held = lock
  const heartbeat = setInterval(() => { void held.heartbeat().then(ok => { if (!ok) stop() }).catch(stop) }, 5000)
  let prisma: typeof import('../../config/prisma.js')['prisma'] | undefined
  try {
    // Defer database/provider imports until enabled and keep the lock alive
    // while loading them. Always release it, including an import failure.
    const [db, { stageSource }, { renderImage }, { renderVideo, directFromPrefix }, { renderStoryboard }] = await Promise.all([
      import('../../config/prisma.js'), import('./source.js'), import('./image.js'), import('./video.js'), import('./storyboard.js'),
    ])
    const manual = kind === 'video' ? await import('./manual-frame.js') : undefined
    prisma = db.prisma
    const database = prisma
    const deps: WorkerDependencies = {
      loadFile: id => database.file.findUnique({ where: { id }, include: { connectedAccount: true } }),
      stageSource, renderImage, renderVideo, directFromPrefix, renderStoryboard, ownsLock: held.owns,
    }
    if (localStop.signal.aborted || !await held.owns()) return
    await recoverRunningJobs(root, kind, held.owns)
    let lastCleanup = 0, lastBackfill = 0
    while (!localStop.signal.aborted) {
      try {
        const now = Date.now()
        if (now - lastCleanup >= setting('RENDITION_CLEANUP_INTERVAL_MS', 5 * 60_000, 1000, 24 * 60 * 60_000)) {
          await cleanupRenditions(root, kind); lastCleanup = now
        }
        let manualProcessed = false
        if (manual) {
          const claim = await claimManualFrame(database)
          if (claim) {
            manualProcessed = true
            if (!await processManualFrame(root, database, claim, { stageSource, renderManualFrame: manual.renderManualFrame, ownsLock: held.owns }, localStop.signal)) {
              console.error('[renditions] cancelled manual frame did not stop; terminating worker')
              process.exit(1)
            }
          }
        }
        // Give ordinary rendition jobs a turn even under sustained manual load.
        const job = await nextRenditionJob(root, kind)
        if (job) {
          if (!await processRenditionJob(root, job, deps, localStop.signal)) {
            console.error('[renditions] cancelled job did not stop; terminating worker')
            // Do not run another job while the first still has active work.
            // The next worker recovers its running/queued record and scratch.
            process.exit(1)
          }
        } else if (kind === 'image' && now - lastBackfill >= setting('RENDITION_BACKFILL_INTERVAL_MS', 30_000, 1000, 24 * 60 * 60_000)) {
          await runImageBackfillBatch(root, database); lastBackfill = now
        } else if (!manualProcessed) await sleep(setting('RENDITION_POLL_MS', 2000, 100, 60_000), undefined, { signal: localStop.signal }).catch(() => {})
      } catch {
        if (!localStop.signal.aborted) {
          // A filesystem failure before the normal job try/finally may have
          // left a running record. There is only one active job in this loop.
          if (await held.owns()) await recoverRunningJobs(root, kind, held.owns).catch(() => {})
          console.warn('[renditions] worker iteration failed; retrying')
          await sleep(5000, undefined, { signal: localStop.signal }).catch(() => {})
        }
      }
    }
  } finally {
    clearInterval(heartbeat)
    shutdown.removeEventListener('abort', stop)
    await held.release()
    await prisma?.$disconnect()
  }
}

if (require.main === module) {
  const kind = process.argv[2]
  if (kind !== 'image' && kind !== 'video') {
    console.error('Usage: node dist/modules/renditions/worker.js image|video')
    process.exitCode = 2
  } else {
    const controller = new AbortController()
    process.once('SIGTERM', () => controller.abort())
    process.once('SIGINT', () => controller.abort())
    runRenditionWorker(kind, controller.signal).catch(() => {
      console.error('[renditions] worker could not start')
      process.exitCode = 1
    })
  }
}
