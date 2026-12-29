import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import {
  jobDirectory,
  loadJob,
  readManifest,
  releaseSlot,
  writeJsonAtomic,
  type Job,
} from './queue.js'
import { removeJob } from './worker-fs.js'
import { createJobRun } from './worker-guard.js'
import { publishStaged, stagePrepared } from './worker-publish.js'
import { loadCurrentSource, renderPrepared } from './worker-render.js'
import { attemptsLimit, retryAvailableAt } from './worker-settings.js'
import type {
  JobExecutionContext,
  JobSetupOptions,
  WorkerContext,
  WorkerDependencies,
} from './worker-types.js'

type LoadedJob = { dir: string; job: Job }
type LockChecks = { holds: () => Promise<boolean>; owns: () => Promise<boolean> }

async function loadExecutionJob(root: string, original: Job): Promise<LoadedJob | undefined> {
  const dir = jobDirectory(root, original)
  const job = await loadJob(dir)
  if (
    job === undefined ||
    job.slotToken !== original.slotToken ||
    job.version !== original.version ||
    job.kind !== original.kind ||
    job.status === 'failed'
  )
    return undefined
  return { dir, job }
}

function createLockChecks(deps: WorkerDependencies, shutdown: AbortSignal): LockChecks {
  const holds = async () => !deps.ownsLock || (await deps.ownsLock())
  const owns = async () => !shutdown.aborted && (await holds())
  return { holds, owns }
}

async function markRunning(dir: string, job: Job): Promise<void> {
  job.status = 'running'
  job.attempts++
  job.updatedAt = Date.now()
  await writeJsonAtomic(path.join(dir, 'job.json'), job)
}

async function createJobExecution(options: JobSetupOptions): Promise<JobExecutionContext> {
  const { root, job, shutdown } = options
  const scratch = await mkdtemp(path.join(root, 'scratch', `${job.kind}-${job.version}-`))
  const output = path.join(scratch, 'output')
  const input = path.join(scratch, 'source')
  await mkdir(output, { mode: 0o700 })
  const run = createJobRun({ scratch, kind: job.kind, shutdown })
  return { ...options, scratch, output, input, run }
}

async function runJobPhases(ctx: JobExecutionContext): Promise<void> {
  const initialSource = await loadCurrentSource(ctx)
  if (initialSource === undefined) return
  const prepared = await renderPrepared(ctx, initialSource)
  if (prepared === undefined) return
  const staged = await stagePrepared(ctx, { source: initialSource, ...prepared })
  if (!(await publishStaged(ctx, staged))) return
  if (await ctx.holds()) await removeJob(ctx.root, ctx.job)
}

function scheduleRetry(job: Job, shutdown: AbortSignal): boolean {
  const isShutdown = shutdown.aborted
  job.updatedAt = Date.now()
  if (isShutdown) job.attempts = Math.max(0, job.attempts - 1)
  const failed = job.attempts >= attemptsLimit()
  job.status = failed ? 'failed' : 'queued'
  job.availableAt = retryAvailableAt(job.attempts)
  return failed
}

async function handleJobFailure(ctx: JobExecutionContext): Promise<void> {
  if (!(await ctx.holds())) return
  const failed = scheduleRetry(ctx.job, ctx.shutdown)
  await writeJsonAtomic(path.join(ctx.dir, 'job.json'), ctx.job)
  if (failed) await releaseSlot(ctx.root, { slot: ctx.job.slot, token: ctx.job.slotToken })
}

async function executeJob(ctx: JobExecutionContext): Promise<boolean> {
  try {
    await runJobPhases(ctx)
  } catch {
    await handleJobFailure(ctx)
  } finally {
    await ctx.run.dispose()
  }
  return !ctx.run.isUnsettled()
}

// DESIGN: Publish only after validation, a current-source recheck and one atomic rename.
// DESIGN: False means timed-out work ignored cancellation and the worker must exit.
export async function processRenditionJob(original: Job, context: WorkerContext): Promise<boolean> {
  const { root, deps, shutdown } = context
  const found = await loadExecutionJob(root, original)
  if (found === undefined) return true
  const { dir, job } = found
  const { holds, owns } = createLockChecks(deps, shutdown)
  const published = await readManifest(path.join(root, 'artifacts', job.version), job.version)
  if (!(await owns())) return true
  if (published !== undefined) {
    await removeJob(root, job)
    return true
  }
  await markRunning(dir, job)
  const execution = await createJobExecution({ ...context, dir, job, holds, owns })
  return await executeJob(execution)
}
