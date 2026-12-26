import { setTimeout as sleep } from 'node:timers/promises'
import { runImageBackfillBatch } from './backfill.js'
import { cleanupRenditions } from './cleanup.js'
import { claimManualFrame, processManualFrame } from './manual-frame-queue.js'
import { ensureRoot, renditionRoot, type RenditionKind } from './queue.js'
import { processRenditionJob } from './worker-job.js'
import { acquireWorkerLock, nextRenditionJob, recoverRunningJobs } from './worker-schedule.js'
import { backfillIntervalMs, cleanupIntervalMs, pollMs } from './worker-settings.js'
import type { WorkerDependencies, WorkerLock } from './worker-types.js'

const LOCK_WAIT_MS = 5_000
const HEARTBEAT_INTERVAL_MS = 5_000
const ITERATION_RETRY_MS = 5_000

type Database = typeof import('../../config/prisma.js')['prisma']
type ManualModule = typeof import('./manual-frame.js')
type WorkerModules = {
  database: Database
  stageSource: typeof import('./source.js')['stageSource']
  renderImage: typeof import('./image.js')['renderImage']
  renderVideo: typeof import('./video.js')['renderVideo']
  directFromPrefix: typeof import('./video.js')['directFromPrefix']
  renderStoryboard: typeof import('./storyboard.js')['renderStoryboard']
  manual: ManualModule | undefined
}
type WorkerLoopContext = {
  root: string
  kind: RenditionKind
  database: Database
  deps: WorkerDependencies
  lock: WorkerLock
  signal: AbortSignal
  manual: ManualModule | undefined
  lastCleanup: number
  lastBackfill: number
}
type WorkerSessionOptions = {
  root: string
  kind: RenditionKind
  modules: WorkerModules
  lock: WorkerLock
  signal: AbortSignal
}

async function waitForWorkerLock(
  root: string,
  options: { kind: RenditionKind; shutdown: AbortSignal },
): Promise<WorkerLock | undefined> {
  let lock: WorkerLock | undefined
  while (!options.shutdown.aborted) {
    lock = await acquireWorkerLock(root, options.kind)
    if (lock !== undefined) return lock
    try {
      await sleep(LOCK_WAIT_MS, undefined, { signal: options.shutdown })
    } catch {
      return undefined
    }
  }
  return undefined
}

function createStopControl(shutdown: AbortSignal): { localStop: AbortController; stop: () => void } {
  const localStop = new AbortController()
  const stop = () => localStop.abort()
  shutdown.addEventListener('abort', stop, { once: true })
  if (shutdown.aborted) stop()
  return { localStop, stop }
}

function startWorkerHeartbeat(lock: WorkerLock, stop: () => void): NodeJS.Timeout {
  return setInterval(() => {
    void lock.heartbeat().then(ok => { if (!ok) stop() }).catch(stop)
  }, HEARTBEAT_INTERVAL_MS)
}

async function loadWorkerModules(kind: RenditionKind): Promise<WorkerModules> {
  const [db, source, image, video, storyboard] = await Promise.all([
    import('../../config/prisma.js'),
    import('./source.js'),
    import('./image.js'),
    import('./video.js'),
    import('./storyboard.js'),
  ])
  const manual = kind === 'video' ? await import('./manual-frame.js') : undefined
  return {
    database: db.prisma,
    stageSource: source.stageSource,
    renderImage: image.renderImage,
    renderVideo: video.renderVideo,
    directFromPrefix: video.directFromPrefix,
    renderStoryboard: storyboard.renderStoryboard,
    manual,
  }
}

function createDependencies(modules: WorkerModules, ownsLock: () => Promise<boolean>): WorkerDependencies {
  return {
    loadFile: id => modules.database.file.findUnique({ where: { id }, include: { connectedAccount: true } }),
    stageSource: modules.stageSource,
    renderImage: modules.renderImage,
    renderVideo: modules.renderVideo,
    directFromPrefix: modules.directFromPrefix,
    renderStoryboard: modules.renderStoryboard,
    ownsLock,
  }
}

async function runWorkerIterations(options: WorkerSessionOptions): Promise<void> {
  const deps = createDependencies(options.modules, options.lock.owns)
  if (options.signal.aborted || !await options.lock.owns()) return
  // WHY: A restart may reset running jobs only while it owns this kind's lock.
  await recoverRunningJobs(options.root, { kind: options.kind, owns: options.lock.owns })
  const context: WorkerLoopContext = {
    root: options.root,
    kind: options.kind,
    database: options.modules.database,
    deps,
    lock: options.lock,
    signal: options.signal,
    manual: options.modules.manual,
    lastCleanup: 0,
    lastBackfill: 0,
  }
  await runWorkerLoop(context)
}

async function maybeCleanup(context: WorkerLoopContext, now: number): Promise<void> {
  if (now - context.lastCleanup < cleanupIntervalMs()) return
  await cleanupRenditions(context.root, context.kind)
  context.lastCleanup = now
}

async function processManualClaim(context: WorkerLoopContext): Promise<boolean> {
  const manual = context.manual
  if (manual === undefined) return false
  const claim = await claimManualFrame(context.database)
  if (claim === undefined) return false
  const deps = {
    stageSource: context.deps.stageSource,
    renderManualFrame: manual.renderManualFrame,
    ownsLock: context.lock.owns,
  }
  const completed = await processManualFrame(context.root, { db: context.database, claim, deps, shutdown: context.signal })
  if (!completed) {
    console.error('[renditions] cancelled manual frame did not stop; terminating worker')
    process.exit(1)
  }
  return true
}

async function runWorkerIteration(context: WorkerLoopContext): Promise<void> {
  const now = Date.now()
  await maybeCleanup(context, now)
  const manualProcessed = await processManualClaim(context)
  // WHY: Give ordinary jobs a turn even under sustained manual load.
  const job = await nextRenditionJob(context.root, context.kind)
  if (job !== undefined) {
    if (!await processRenditionJob(job, { root: context.root, deps: context.deps, shutdown: context.signal })) {
      // WHY: Do not start another job while cancelled work is still active.
      console.error('[renditions] cancelled job did not stop; terminating worker')
      process.exit(1)
    }
  } else if (context.kind === 'image' && now - context.lastBackfill >= backfillIntervalMs()) {
    await runImageBackfillBatch(context.root, context.database)
    context.lastBackfill = now
  } else if (!manualProcessed) {
    await sleep(pollMs(), undefined, { signal: context.signal }).catch(() => undefined)
  }
}

async function handleIterationFailure(context: WorkerLoopContext): Promise<void> {
  if (context.signal.aborted) return
  if (await context.lock.owns()) {
    // WHY: A failed iteration may leave a running record; only one job is active in this loop.
    await recoverRunningJobs(context.root, { kind: context.kind, owns: context.lock.owns }).catch(() => undefined)
  }
  console.warn('[renditions] worker iteration failed; retrying')
  await sleep(ITERATION_RETRY_MS, undefined, { signal: context.signal }).catch(() => undefined)
}

async function runWorkerLoop(context: WorkerLoopContext): Promise<void> {
  while (!context.signal.aborted) {
    try {
      await runWorkerIteration(context)
    } catch {
      await handleIterationFailure(context)
    }
  }
}

export async function runRenditionWorker(kind: RenditionKind, shutdown: AbortSignal): Promise<void> {
  const root = renditionRoot()
  if (root === undefined) {
    console.warn('[renditions] RENDITION_ROOT is not configured; worker is disabled')
    return
  }
  await ensureRoot(root)
  const lock = await waitForWorkerLock(root, { kind, shutdown })
  if (lock === undefined) return
  const { localStop, stop } = createStopControl(shutdown)
  const heartbeat = startWorkerHeartbeat(lock, stop)
  let prisma: Database | undefined
  try {
    // WHY: Defer optional imports until enabled and keep the lock alive while loading.
    const modules = await loadWorkerModules(kind)
    prisma = modules.database
    await runWorkerIterations({ root, kind, modules, lock, signal: localStop.signal })
  } finally {
    clearInterval(heartbeat)
    shutdown.removeEventListener('abort', stop)
    await lock.release()
    await prisma?.$disconnect()
  }
}
