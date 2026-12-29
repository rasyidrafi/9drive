import type { workerRecoveryPolicy } from '../../config/recovery.js'
import { lstat, opendir, rm } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { prisma } from '../../config/prisma.js'
import { reconcileRecoveryArtifacts } from './artifacts.js'
import { backfillRecoveryFailures } from './backfill.js'
import { executeRecoveryJob } from './execute.js'
import { claimRecoveryJob, resumeVerifiedRecoveryJobs, finishRecoveryJob, heartbeatRecoveryJob, recoveryEnabled, type RecoveryClaim } from './job.js'
import { renderPresentation } from './presentation.js'
import { retireSupersededPublications } from './retention.js'
import { checkRecoverySandbox } from './sandbox.js'

const renewMs = 15_000
const leaseMs = 60_000
const attemptLimitMs = 7_200_000
const timeoutRetryMs = 60_000
const idleMs = 2_000
const backfillMs = 300_000
const backfillPage = 20
const diskGraceMs = 86_400_000
const privateMask = 0o077
const workspacePattern = /^\.workspace-[A-Za-z0-9]{6}$/

type Worker = { root: string; signal: AbortSignal; policy: ReturnType<typeof workerRecoveryPolicy>; wait: (ms: number, signal: AbortSignal) => Promise<void> }

async function renew(claim: RecoveryClaim, { signal, wait, lost }: Worker & { lost: AbortController }) {
  while (!signal.aborted) {
    await wait(renewMs, signal)
    signal.throwIfAborted()
    if (!await heartbeatRecoveryJob(claim, leaseMs)) { lost.abort(); return }
  }
}

async function processClaim(claim: RecoveryClaim, options: Worker) {
  const lost = new AbortController()
  const finished = new AbortController()
  const signal = AbortSignal.any([options.signal, lost.signal, finished.signal])
  const heartbeat = renew(claim, { ...options, signal, lost }).catch(() => lost.abort())
  try {
    const deadline = AbortSignal.timeout(attemptLimitMs)
    await executeRecoveryJob({ ...options, claim, signal: AbortSignal.any([signal, deadline]), render: renderPresentation })
    if (deadline.aborted && !signal.aborted) {
      await finishRecoveryJob(claim, { kind: 'retry', reasonCode: 'RECOVERY_TIMEOUT', delayMs: timeoutRetryMs })
    }
  } finally {
    finished.abort()
    await heartbeat
  }
}

async function removeAbandonedWorkspaces({ root, signal }: Worker, cutoff: Date) {
  for await (const entry of await opendir(root)) {
    signal.throwIfAborted()
    if (!entry.isDirectory() || !workspacePattern.test(entry.name)) continue
    const path = join(root, entry.name)
    const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    if (stat?.isDirectory() === true && stat.ctimeMs < cutoff.getTime()) {
      await rm(path, { recursive: true, force: true })
    }
  }
}

async function validateRoot(root: string) {
  const info = await lstat(root)
  if (!isAbsolute(root) || !info.isDirectory() || (info.mode & privateMask) !== 0 || info.uid !== process.getuid?.()) {
    throw new Error('Recovery root must be an absolute, private directory owned by the worker')
  }
}

function pagedMaintenance(run: (cursor: string | undefined) => Promise<string | undefined>) {
  let cursor: string | undefined
  let next = Date.now()
  return async () => {
    if (Date.now() < next) return
    cursor = await run(cursor)
    next = Date.now() + (cursor === undefined ? backfillMs : idleMs)
  }
}

export async function startRecoveryWorker(options: Worker) {
  if (!recoveryEnabled()) return
  const { root, signal, wait } = options
  await validateRoot(root)
  await checkRecoverySandbox(signal)
  let cursor: string | null = null
  let nextBackfill = Date.now()
  let nextSweep = Date.now()
  const maintainRetention = pagedMaintenance(retireSupersededPublications)
  const resumeVerified = pagedMaintenance(resumeVerifiedRecoveryJobs)
  async function sweepIfDue() {
    if (Date.now() < nextSweep) return
    nextSweep = Date.now() + diskGraceMs
    const cutoff = new Date(Date.now() - diskGraceMs)
    await removeAbandonedWorkspaces(options, cutoff)
    await reconcileRecoveryArtifacts({ root, signal, olderThan: cutoff,
      isReferenced: async artifactKey => (await prisma.mediaRecoveryJob.count({ where: { artifactKey } })) > 0 })
  }
  while (!signal.aborted) {
    await sweepIfDue()
    const claim = await claimRecoveryJob(leaseMs, options.policy)
    if (claim !== null) await processClaim(claim, options)
    else {
      if (Date.now() >= nextBackfill) {
        cursor = await backfillRecoveryFailures({ afterId: cursor ?? undefined, limit: backfillPage })
        nextBackfill = cursor === null ? Date.now() + backfillMs : Date.now() + idleMs
      }
      await wait(idleMs, signal)
    }
    await maintainRetention()
    await resumeVerified()
  }
}
